## ADDED Requirements

### Requirement: 回数の制限をかける呼び出しと上限

サーバーは次の呼び出しの回数を、決めた単位と窓（固定の時間の区切り）ごとに数え、上限を超えた呼び出しを断る SHALL。

| 対象 | 単位 | 上限 | 数える場所 |
|------|------|------|-----------|
| `GET /api/ogp` | 送信元 IP | 60 回 / 1 分 | いつもメモリ（インスタンスごと。今と同じ） |
| `sync.merge` | ユーザー | 20 回 / 1 時間 | 下の「回数を数える場所」 |
| `sync.push` | ユーザー | 60 回 / 1 分 | 同上 |

tRPC の HTTP バッチで 1 つのリクエストに複数の呼び出しがあるときは、呼び出しごとに 1 回と数える。

#### Scenario: OGP の取得は同じ IP から 1 分に 60 回まで通し、61 回目を 429 で断る
- **WHEN** 同じ送信元 IP から 1 分の窓の中で `GET /api/ogp` を 61 回呼ぶ
- **THEN** 60 回目までは今どおりに処理される
- **AND** 61 回目は外のサイトに接続せず、ステータス 429、本文 `{"error":"Too many requests"}`、`Retry-After` に窓が明けるまでの秒数（1 以上の整数）を返す

#### Scenario: OGP の制限は IP ごとに別に数える
- **WHEN** IP A が上限に達したあとで、IP B が `GET /api/ogp` を呼ぶ
- **THEN** IP B の呼び出しは処理される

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

## MODIFIED Requirements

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
- **WHEN** `2001:db8:1:2::1` と `2001:db8:1:2:ffff::9` から、それぞれグループの QR コードの読み取り（`groupInvites.openQr`）を呼ぶ
- **THEN** 2 つは同じキーで数えられる
- **AND** `2001:db8:1:3::1` は別のキーで数えられる

## REMOVED Requirements

### Requirement: 回数の制限の対象と上限

**Reason**: 平文のグループと 8 文字のコードをなくすので、それだけのための Scenario と文を外す（コードでの参加の制限）。

**Migration**: 残りは「回数の制限をかける呼び出しと上限」に移す。
