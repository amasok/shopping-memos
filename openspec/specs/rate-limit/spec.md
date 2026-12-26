# rate-limit Specification

## Purpose

サーバーの呼び出し（`/api/ogp` と、ログイン中の tRPC の一部）の回数の制限を定める。対象と上限、送信元 IP の取り方、回数を数える場所（Upstash Redis かメモリ）、Redis が使えないときの扱い、断られたときのクライアントの振る舞いを含む。

## Requirements

### Requirement: 回数の制限の対象と上限

サーバーは次の呼び出しの回数を、決めた単位と窓（固定の時間の区切り）ごとに数え、上限を超えた呼び出しを断る SHALL。

| 対象 | 単位 | 上限 | 数える場所 |
|------|------|------|-----------|
| `GET /api/ogp` | 送信元 IP | 60 回 / 1 分 | いつもメモリ（インスタンスごと。今と同じ） |
| `identity.joinByInviteCode` | 送信元 IP | 30 回 / 1 時間 | 下の「回数を数える場所」 |
| `sync.merge` | ユーザー | 20 回 / 1 時間 | 同上 |
| `sync.push` | ユーザー | 60 回 / 1 分 | 同上 |

tRPC の HTTP バッチで 1 つのリクエストに複数の呼び出しがあるときは、呼び出しごとに 1 回と数える。

#### Scenario: OGP の取得は同じ IP から 1 分に 60 回まで通し、61 回目を 429 で断る
- **WHEN** 同じ送信元 IP から 1 分の窓の中で `GET /api/ogp` を 61 回呼ぶ
- **THEN** 60 回目までは今どおりに処理される
- **AND** 61 回目は外のサイトに接続せず、ステータス 429、本文 `{"error":"Too many requests"}`、`Retry-After` に窓が明けるまでの秒数（1 以上の整数）を返す

#### Scenario: OGP の制限は IP ごとに別に数える
- **WHEN** IP A が上限に達したあとで、IP B が `GET /api/ogp` を呼ぶ
- **THEN** IP B の呼び出しは処理される

#### Scenario: 招待コードでの参加は同じ IP から 1 時間に 30 回を超えると断る
- **WHEN** 同じ送信元 IP から、別々のユーザーで 1 時間の窓の中に `identity.joinByInviteCode` を 31 回呼ぶ
- **THEN** 31 回目は招待コードを調べずに `TOO_MANY_REQUESTS` で断られる
- **AND** ユーザー単位の試行の記録（`recordInviteCodeAttempt`）は増えない

#### Scenario: 招待コードのユーザー単位の制限は今どおり残る
- **WHEN** 1 人のユーザーが 1 時間に `identity.joinByInviteCode` を 11 回呼ぶ（IP の上限には届かない）
- **THEN** 11 回目は今どおり「試行回数が上限に達しました。しばらくしてからお試しください」の `TOO_MANY_REQUESTS` で断られる

#### Scenario: マージはユーザーごとに 1 時間 20 回を超えると断る
- **WHEN** 1 人のユーザーが 1 時間の窓の中で `sync.merge` を 21 回呼ぶ
- **THEN** 21 回目は DB に書かずに `TOO_MANY_REQUESTS` で断られる
- **AND** ほかのユーザーの `sync.merge` は断られない

#### Scenario: push はユーザーごとに 1 分 60 回を超えると断る
- **WHEN** 1 人のユーザーが 1 分の窓の中で `sync.push` を 61 回呼ぶ
- **THEN** 61 回目は操作を適用せずに `TOO_MANY_REQUESTS` で断られる

#### Scenario: バッチの中の呼び出しは 1 つずつ数える
- **WHEN** 1 つの HTTP バッチに `sync.push` の呼び出しを 2 つ入れて送る
- **THEN** `sync.push` の回数は 2 増える

#### Scenario: ログインしていない呼び出しは数えない
- **WHEN** ログインしていない状態で `sync.push` を呼ぶ
- **THEN** 今どおり `UNAUTHORIZED` で断られ、回数の記録（Redis・メモリ）には触れない

#### Scenario: 断る応答の文言
- **WHEN** tRPC の呼び出しが回数の上限で断られる
- **THEN** エラーのコードは `TOO_MANY_REQUESTS`、メッセージは「リクエストが多すぎます。しばらくしてからお試しください」

### Requirement: 回数を数える場所

`GET /api/ogp` のほかの対象の回数は、環境変数 `UPSTASH_REDIS_REST_URL` と `UPSTASH_REDIS_REST_TOKEN` の両方があるときは Upstash Redis で数え、どちらかが無いときはプロセスのメモリで数える SHALL。`GET /api/ogp` は環境変数に関わらずメモリで数え、Redis を使わない SHALL。Redis のキーは、環境の前置き（`VERCEL_ENV` の値。無ければ `local`）と対象の名前を含み、本番と Preview の回数が混ざらない SHALL。

#### Scenario: 環境変数が無いときはメモリで数える
- **WHEN** `UPSTASH_REDIS_REST_URL` か `UPSTASH_REDIS_REST_TOKEN` が無い状態で、上限を超えて呼ぶ
- **THEN** Redis に接続せず、メモリで数えて上限を超えた分を断る

#### Scenario: 環境変数があるときは Redis の判定で応答が決まる
- **WHEN** 両方の環境変数がある状態で、Redis の判定が「上限を超えた」を返す
- **THEN** メモリの回数がまだ上限に届いていなくても、呼び出しは断られる
- **AND** Redis の判定が「通す」なら、メモリの回数は増えない

#### Scenario: 同じ Redis を使う 2 つのインスタンスは合わせて数える
- **WHEN** 同じ Redis（テストでは同じ偽の Redis）を使う 2 つの limiter に、同じキーで合わせて上限を超えるまで呼ぶ
- **THEN** 合わせた回数が上限を超えた呼び出しが断られる

#### Scenario: OGP は環境変数があっても Redis を使わない
- **WHEN** 両方の環境変数がある状態で `GET /api/ogp` を呼ぶ
- **THEN** Redis に問い合わせず、メモリで数える

#### Scenario: 本番と Preview のキーは分かれる
- **WHEN** `VERCEL_ENV=production` と `VERCEL_ENV=preview` で同じユーザー・同じ対象のキーを作る
- **THEN** 2 つのキーは違う文字列になり、どちらにも対象の名前が入る

### Requirement: Redis が使えないとき

Redis への問い合わせがエラーになったとき、または決めた時間（1 秒）までに答えが無いときは、そのリクエストをメモリで数えて判定する SHALL（Redis で数える 3 つすべて）。Redis が使えないことを理由に、呼び出しをすべて断ったり、制限なしで通したりしない SHALL。一度 Redis が使えなかったインスタンスは、そのあと 30 秒は Redis に問い合わせずにメモリで数える SHALL。そのときはサーバーのログに警告を出す（応答には出さない）SHALL。

#### Scenario: Redis がエラーのときはメモリで数えて判定する
- **WHEN** Redis への問い合わせが例外を投げる状態で、同じキーで上限を超えて呼ぶ
- **THEN** 上限まではメモリの数で通し、超えた分を断る
- **AND** サーバーのログに警告が出る

#### Scenario: Redis が時間内に答えないときはメモリで数えて判定する
- **WHEN** Redis の判定が時間切れ（`@upstash/ratelimit` の `reason: "timeout"`。limiter には `timeout: 1000` を渡す）で返る
- **THEN** そのリクエストはメモリの数で判定される（時間切れの「通す」をそのまま使わない）

#### Scenario: Redis が使えなかったあと 30 秒は Redis に問い合わせない
- **WHEN** Redis への問い合わせが失敗し、その 10 秒後と 31 秒後に同じ limiter を呼ぶ
- **THEN** 10 秒後は Redis に問い合わせずにメモリで判定し、31 秒後は Redis に問い合わせる

### Requirement: 断られたときのクライアント

ログイン中の同期（`SyncEngine`）は、`sync.push` が `TOO_MANY_REQUESTS` で断られたとき、未送信の操作を残したまま、今の「あとで送り直す」（待ちを 2 秒から 5 分まで延ばす）に入る SHALL。ゲストのマージ（`DataMergeContext`）は、`sync.merge` が断られたとき、今の失敗と同じくエラーを出して「もう一度」で送り直せる状態にし、ゲストのデータを消さない SHALL。

#### Scenario: push が回数の上限で断られても未送信の操作は消えず、あとで送り直す
- **WHEN** `sync.push` が `TOO_MANY_REQUESTS`（HTTP 429）で断られる
- **THEN** 同期は送り直しを予約し、キューの操作は残ったまま

#### Scenario: マージが回数の上限で断られてもゲストのデータは残る
- **WHEN** ログインしたあとの `sync.merge` が `TOO_MANY_REQUESTS` で断られる
- **THEN** マージのエラーとして「リクエストが多すぎます。しばらくしてからお試しください」が出て、端末のゲストのデータは消えない

### Requirement: 送信元 IP は x-real-ip だけから取る

送信元 IP は、Vercel が設定する `x-real-ip` だけから取る SHALL。無いとき、または 1 つの IP として読めないときは `unknown` とし、制限を外さない SHALL。クライアントが送れる `x-forwarded-for` と、`x-vercel-forwarded-for` は使わない SHALL。回数のキーにするときは、IPv4 はそのまま、IPv6 は先頭の 64 ビット（/64）にそろえる SHALL。認証の上限と記録も、同じ取り方を使う SHALL。

#### Scenario: x-forwarded-for を偽っても数え先は変わらない
- **WHEN** `x-real-ip` が同じで、`x-forwarded-for` だけが違う 2 つのリクエストから IP を取る
- **THEN** 2 つは同じ IP として数えられる

#### Scenario: x-real-ip が無ければ unknown として数える
- **WHEN** `x-real-ip` が無く、`x-vercel-forwarded-for` が `203.0.113.5, 10.0.0.1` のリクエストから IP を取る
- **THEN** IP は `unknown` になり、回数の制限はかかる

#### Scenario: IP として読めない値は unknown として数える
- **WHEN** `x-real-ip` が `203.0.113.5, 10.0.0.1` のリクエストと、`abc` のリクエストから IP を取る
- **THEN** どちらも `unknown` になり、同じ 1 つの枠で数えられる

#### Scenario: 同じ /64 の IPv6 アドレスは同じ回数として数える
- **WHEN** `2001:db8:1:2::1` と `2001:db8:1:2:ffff::9` から、それぞれ `identity.joinByInviteCode` を呼ぶ
- **THEN** 2 つは同じキーで数えられる
- **AND** `2001:db8:1:3::1` は別のキーで数えられる

### Requirement: MCP の回数の上限

サーバーは、`/api/mcp` の要求を、認証の前に送信元 IP ごとに 1 分 300 回（いつもメモリ）、認証の後にトークンごとに 1 分 60 回まで受け付けなければならない（MUST）。書く道具は利用者ごとに 1 分 20 回・24 時間 200 回、トークンの発行は `authKey` の合った要求だけを数えて利用者ごとに 24 時間 10 回までとする。トークンの取り消しは数えない。1 つの要求に呼び出しを 2 つ以上まとめたものは、受け付けない（MUST NOT）。外部のエージェントのお知らせのプッシュは、追加・変更・リスト作成を合わせて利用者ごとに 1 時間に 1 回、削除はそれとは別に 1 時間に 1 回までとし、安全のお知らせのプッシュの枠を使い切らせない（お知らせには残す）。数える場所と Redis が使えないときの扱いは、今の規則に従う。

#### Scenario: トークンの上限を超えた要求は 429 で断る
- **WHEN** 同じトークンで 1 分の窓の中に 61 回要求する
- **THEN** 61 回目は鍵を開かずに 429 で断られ、`Retry-After` が付く

#### Scenario: まとめた呼び出しで上限をすり抜けられない
- **WHEN** 2025-11-25 の版の形で、`list_items` の呼び出しを 2 つ入れた配列を 1 つの要求で送る
- **THEN** 400 で断られ、道具は 1 つも動かない

#### Scenario: 書く道具の上限はトークンを替えても同じ人で数える
- **WHEN** 1 人の利用者が、2 つのトークンを使って 1 分の窓の中に書く道具を合わせて 21 回呼ぶ
- **THEN** 21 回目は何も書かずに断られ、待つ秒数が返る

#### Scenario: 鍵を持つことを示せない発行は枠を減らさない
- **WHEN** `authKey` の違う発行の要求が 10 回届いた後に、本人が正しく発行する
- **THEN** 本人の発行は通る

#### Scenario: 削除をくり返しても大事なプッシュは止まらない
- **WHEN** エージェントが 1 時間の間に 25 回に分けて商品を消した後に、パスキーが追加される
- **THEN** 削除のプッシュは 1 回だけで、パスキーの追加のプッシュは届く

### Requirement: 端末での暗号化の操作の回数の上限

サーバーは次の呼び出しの回数を、決めた単位と窓（固定の時間の区切り）ごとに数え、上限を超えた呼び出しを断る SHALL。

| 対象（1 行の中は合わせて数える） | 単位 | 上限 |
|------|------|------|
| `e2ee.setup` | ユーザー | 20 回 / 1 時間 |
| `e2ee.addWrap`・`e2ee.replaceRecovery` | ユーザーと送信元 IP のそれぞれ | 10 回 / 24 時間 |
| `e2ee.pendingRows`・`e2ee.reencrypt`・`e2ee.completeMigration` | ユーザー | 120 回 / 1 分 |
| `e2ee.requestReset`・`e2ee.executeReset` | ユーザー | 20 回 / 1 時間 |

`e2ee.deleteWrap` と `e2ee.cancelReset` は数えない。

#### Scenario: 作り直しの申し込みは 1 時間に 20 回を超えると断り、取り消しは断らない
- **WHEN** 1 人のユーザーが 1 時間の窓の中で `e2ee.requestReset` を 21 回呼んだ後、正しい `authKey` で `e2ee.cancelReset` を呼ぶ
- **THEN** 21 回目の申し込みは `TOO_MANY_REQUESTS` で断られ、取り消しは通る

#### Scenario: 違う authKey の包みの変更は回数に数えない
- **WHEN** 違う `authKey` で `e2ee.addWrap` を 10 回呼んだ後、正しい `authKey` で呼ぶ
- **THEN** 最後の呼び出しは回数の上限では断られない（セッションだけを持つ他人が、鍵を持つ本人の回数を使い切れない）
