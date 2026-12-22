# Design: 認証まわりのメールと IP の暗号化と、ログイン履歴（#306）

## 置き場所と依存の向き

すべて identity コンテキストとサーバーの infrastructure に置く。domain は暗号も DB も知らない。

| もの | 置き場所 |
|---|---|
| 用途ごとの HMAC（鍵の導出とハッシュ） | `src/infrastructure/crypto/keyedHash.ts`（新規） |
| 移行の間だけ平文も読む列の型 | `src/infrastructure/db/drizzle/encryptedText.ts` に引数を足す（段階 4 で消す） |
| `rate_limits.key` のハッシュ | `src/infrastructure/auth/encryptingAdapter.ts` |
| 履歴に残す値の決まり（方法の判定・User-Agent の整形・上限・期間） | `src/modules/identity/domain/services/loginHistoryPolicy.ts`（新規。純粋関数） |
| 履歴の書き込み | `src/modules/identity/infrastructure/LoginEventRepository.ts`（新規） |
| 期限の掃除 | `src/modules/identity/infrastructure/authRecordPurge.ts`（新規） |
| 調査用の読み出しと API | `src/modules/identity/infrastructure/authRecordReader.ts`・`src/app/api/maintenance/auth-records/route.ts`（新規） |

## D1: Better Auth 1.7.25 が列をどう使うか（確かめた結果）

`node_modules` の `better-auth`・`@better-auth/core`・`@better-auth/passkey`・`@better-auth/drizzle-adapter` の `dist` を読んだ。

| 列 | 書く所 | 検索・比較 | 応答 |
|---|---|---|---|
| `ipAddress`・`userAgent` | `better-auth/dist/db/internal-adapter.mjs` の `createSession` だけ（取れなければ空文字）。`updateSession` の呼び出し（`api/routes/session.mjs` の期限の延長）は `expiresAt`・`updatedAt` だけを書く | **なし。** セッションの検索は `token`・`userId`・`expiresAt` だけ | `/get-session` が `parseSessionOutput` を通して、本人のブラウザに自分の値を返す |
| `identifier` | `createVerificationValue`・`reserveVerificationValue` | **等号で検索・削除する**（`findVerificationValue`・`consumeVerificationValue`・`deleteVerificationByIdentifier`）。並びは `createdAt` | なし |
| `auth_verifications.value` | 同上。パスキーの登録では、`@better-auth/passkey` の `generatePasskeyRegistrationOptions` が、`userData` の `name`・`displayName` に**メールアドレスの平文**を入れた JSON を書く | なし（読んだ後にアプリで比べる） | なし |
| `rate_limits.key` | `api/rate-limiter/index.mjs`。値は `createRateLimitKey(ip, path)` = `<IP>\|<パス>` | **等号だけ**（`findMany`・`incrementOne`）。掃除は `lastRequest` で消す | なし |

ここから分かること:

- IP と User-Agent は、毎回違う暗号文にしても Better Auth は困らない。`/get-session` の応答は復号した値で、今と同じ（本人の値だけ）
- `identifier` には、Better Auth の標準の設定 `verification.storeIdentifier` が使える（`db/verification-token-storage.mjs`）。`{ hash: (identifier) => Promise<string> }` を渡すと、作成・検索・消費・削除のすべてで、DB に行く前にハッシュになる。まちがったコードの後の書き直し（`plugins/email-otp/routes.mjs` の `atomicVerifyOTP`）も元の `identifier` から作り直すので、二重にハッシュしない
- 標準の `"hashed"` は鍵のない SHA-256 で、メールアドレスを総当たりで当てられる。鍵付きの関数を渡す
- ハッシュを使う設定のとき、Better Auth は、見つからなければ元の文字列でも探す（`findVerificationValue`・`consumeVerificationValue`）。そのため、切り替えの前に送ったコードもそのまま使える。この動きは設定で止められず、メールの入った文字列が問い合わせの引数に出ることはあるが、DB には保存されない
- セッションの期限切れの行が消えるのは、その Cookie で `/get-session` が呼ばれたときだけ。Cookie が先に消えた端末の行は残り続ける。期限切れの検証の行も、次にだれかがコードを照合するまで残る（どちらも D6 で消す）

## D2: 暗号化する列

- `auth_sessions.ip_address`・`user_agent`、`auth_verifications.value`、`otp_events.ip` は、#297 と同じく同じ列の値を暗号文に置き換える。鍵・形・AAD も #297 のまま（`FIELD_ENCRYPTION_KEYS`）。schema から対象を集めている `encrypt`・`rekey`・`status` に自動で入る
- 空文字も暗号化できる（本体は 28 バイトで、`isEnvelope` の下限と同じ）
- **セッションの列が読めないと、そのセッションの要求は全部 500 になる**（セッションを引くたびに列を復号するため）。だから平文の行が残ったまま平文を断る形にしない。移行の間は `encryptedText(表, 列, { acceptPlaintext: true })` で、暗号文の形でない値をそのまま返す。暗号文の形で復号できない値は、移行の間も例外にする（#297 の D3 と同じ）
- User-Agent は利用者が決められる文字列なので、切り替えの前の行に、たまたま（わざと）暗号文の形の平文が入っていることがありうる。困るのはその本人のセッションだけ。A の後は正しい行も暗号文の形になって見分けられないので、「本番の手順」の 1 で、A を出す直前に、暗号文の形の値が入った行を探して消す（ログインし直しになる）

## D3: HMAC の鍵

- `OTP_EVENT_HMAC_KEY` から、HKDF-SHA256 で用途ごとに 32 バイトの鍵を導く。新しい環境変数は足さない

| 用途 | HKDF のラベル |
|---|---|
| `otp_events.ip_hash` | `shopping-memos:otp-events-ip` |
| `auth_verifications.identifier` | `shopping-memos:auth-verification-identifier` |
| `rate_limits.key` | `shopping-memos:rate-limit-key` |

- 値は `base64url(HMAC-SHA256(導いた鍵, 元の値))`。`server.ts` の `createOtpHasher`（`BETTER_AUTH_SECRET` から HKDF）と同じやり方
- 用途で分けるのは、表どうしで値を突き合わせて「同じ人・同じ IP」と分かるのを防ぐため。IPv4 は約 43 億通りしかないので、鍵のないハッシュでは意味がない
- `EMAIL_LOOKUP_KEY` は使わない。ログインの検索に使い続ける鍵で入れ替えにくいため。`OTP_EVENT_HMAC_KEY` は、入れ替えても、24 時間の回数の数え直しと、送ったばかりのコードの送り直しで済む。ただし `email_hash` も変わるので、入れ替えの前の `otp_events` は調査（D7）で引けなくなる。運用の文書に書く
- `otp_events.email_hash` は今のまま（`OTP_EVENT_HMAC_KEY` をそのまま鍵にする）

## D4: 列ごとの使い方

- **`otp_events`**: `ip_hash text` を足す。`OtpEventRepository` は受け取った IP を最初に `ip_hash` にし、絞り込み・advisory lock・`otpAbusePolicy` への引数と `OtpEventRecord.ip` をすべてその値にする（policy は等しいかだけを見るので、コードは変わらない）。`server.ts` の `sentFromIpToday` は repository に移す。IP に結びつかない記録（`notified` など）は、今と同じ `unknown` を暗号化・ハッシュして入れる。インデックス `(email_hash, ip, kind, created_at)` は、`ip` を `ip_hash` にしたものに作り直す
  - 移行の間、`ip_hash` が NULL の行（切り替えの前の平文の行）は、`ip_hash = H OR (ip_hash IS NULL AND ip = <平文>)` で拾い、上限とロックがゆるまないようにする。暗号化する列は比較に使えないので、この条件だけ生の SQL（値はプレースホルダ）で書き、`encryptedColumns.test.ts` の除外に、段階 4 までの期限付きで足す
  - 拾った行は、`OtpEventRecord` にする時に、`ip_hash` が NULL なら平文の `ip` をハッシュにして `ip` に入れる。`lockAndRead` の**すべての問い合わせ**（この IP の行・最新の `sent`・`unlocked`・その後の `attempted`）で行う。policy は読んだ後にもう一度 `e.ip === ip` で絞るので、SQL で拾うだけでは数えられず、ロックが外れてしまうため
  - `ip` は、`ip_hash` が NULL の行だけで読む（復号する）。いつも読むと、復号できない行が 1 つあるだけで、そのアドレスのコードの送信と照合が 500 になるため。段階 4 の後は、回数の判定で `ip` を読まない
- **`auth_verifications`**: `verification.storeIdentifier` に D3 の関数を渡す。パスキーのチャレンジの識別子（乱数）も同じく通す（場合分けをしない）。`server.ts` の `hasLiveOtp` は自前で `identifier` を引いているので、同じ関数の値で引く。移行の間は元の文字列でも引く
- **`rate_limits`**: `encryptingAdapter` で、モデル `rateLimit` の `create` の `key` と、where の `key` の等号をハッシュにする。`key` を等号以外で使う呼び出しは例外にする（`email` と同じ考え）。切り替えの時に 1 分の数え直しが 1 回起きるが、24 時間の上限は `otp_events` にあるので受け入れる

## D5: ログイン履歴

`login_events`:

| 列 | 型 |
|---|---|
| `id` | text、主キー |
| `user_id` | text、NOT NULL、`users.id`（ON DELETE CASCADE） |
| `method` | text、NOT NULL、CHECK（`email-otp`・`passkey`・`other`） |
| `ip`・`user_agent` | `encryptedText`、NOT NULL |
| `created_at` | timestamp、NOT NULL |

インデックスは `(user_id, created_at)` と `(created_at)`。

- **書く所**: `databaseHooks.session.create.after`（今 `recordUserSeen` を呼んでいる所）。どの方法のログインもここを通る。方法は、hook の 2 つ目の引数の `path` から決める。IP と User-Agent は作ったセッションの値を使う（IP の決め方が 1 つになる）。空なら IP は `unknown`、User-Agent は空文字
- **失敗したログインは入れない**（承認のときに決めた）。ログインしていない他人が行を増やせてしまい、登録のないアドレスの記録も増えるため。コードの失敗は `otp_events` の `attempted`・`locked` で見る。パスキーの失敗は残らないが、署名は当てずっぽうでは通らない
- **上限**: 直近 24 時間に 50 件あれば、新しい分を書かない。古い行を押し出す形にすると、侵入した人がログインを繰り返して最初の記録を消せるため。同時のログインで数件超えるのは受け入れる。上限で書かなかったときは、値を入れずにログに 1 行出す。侵入した人が 50 件を埋めると、その後のログインは履歴に残らない（最初の記録と今のセッションは残る）。調査の文書に、50 件に達した日は「今のセッション」と `otp_events` も見ることを書く
- **User-Agent の整形**: 制御文字（C0・DEL・C1・行区切り）を空白にし、512 文字で切る。調査の時に端末の画面に出すので、画面を操る文字を残さない
- **失敗しても止めない**: 書き込みは応答の前に待つが、エラーはログに `safeErrorSummary` で出すだけにする（`recordUserSeen` と同じ）
- **利用者を消したとき**: 一緒に消える。`otp_events` は利用者に結び付かないので、今と同じく 30 日で消える

## D6: 期限で消す仕組み

`purgeAuthRecords(now)` が、次を 1 つずつ別の文で消す。

| 対象 | 期限 |
|---|---|
| `login_events` | `created_at` から 90 日 |
| `otp_events` | 30 日（今の `purgeExpired` を呼ぶ） |
| `auth_record_views` | 365 日 |
| `auth_sessions`・`auth_verifications` | `expires_at` を過ぎたもの |

- 動かすのは、セッションの作成の後と `sync.pull`。プロセスごとに 1 日 1 回まで（`createDailyWrapPurge` と同じ形）。セッションは 30 日続くので、ログインだけに頼ると、ふだん動かない。`sync.pull` は、アプリを使う人がいれば毎日呼ばれる
- 定期の実行（cron）は足さない。だれも使わない間は消えないが、次に使われた時に消える。調査用の API は、期限を過ぎた行を返さない
- 応答とは切り離して動かし（Next.js の `after`）、失敗はログに出すだけにする

## D7: 調査のときに復号して見る

`POST /api/maintenance/auth-records`、本文 `{ "email": string, "reason": string, "section"?: string, "cursor"?: string }`（承認のときに決めた）。

- **だれが**: 運営者だけ。`AUTH_INVESTIGATION_TOKEN` を Vercel に置いてデプロイし直し、終わったら消してデプロイし直す。ふだんは未設定なので 404 になる。置くのは Production だけで、Sensitive にする（Preview の DB は本番の写しで、鍵も同じなので、Preview には置かない）。消してデプロイし直しても、トークンの入った古いデプロイは生成 URL で残るので、そのデプロイも消す
- **トークンを分ける理由**: 今の `MAINTENANCE_TOKEN` の API は件数しか返さない。こちらは中身を返すので、書き戻しのトークンで見られないようにする。2 つが同じ値なら 404 にする。確かめ方（SHA-256 どうしの `timingSafeEqual`、32 文字以上、違えば 404）は、今の route から共通の関数に出して使う
- **手順**: メールアドレスから `findUserIdByEmail` で利用者を引く → `auth_record_views` に書く → 読んで返す。書けなければ 500 で何も返さない
- **`auth_record_views`**: `id`・`user_id`（ON DELETE CASCADE）・`reason`（`encryptedText`、1〜200 文字）・`ip`（`encryptedText`。要求元）・`created_at`。トークンが漏れて他人に見られたときに、身に覚えのない閲覧として気づけるよう、その利用者の過去の閲覧に加えて、全利用者の直近 30 日の閲覧の件数と最後の日時を応答に入れる（どちらも、その要求の閲覧は除く）。登録のないアドレスの問い合わせは、値を入れずにログに 1 行出す。運営者は DB を直接書き換えられるので、運営者自身への証拠にはならない
- **返すもの**: ログイン履歴（日時・方法・IP・User-Agent）、今のセッション（作成・期限の日時・IP・User-Agent）、`otp_events`（日時・種類・IP）、過去の閲覧。それぞれ新しい順に 500 件まで返し、続きがあれば `nextCursor`（日時と ID）を返す。`section` と `cursor` を渡すと、その種類の続きを返す（`cursor` だけなら 400）。件数で切るだけだと、侵入した人や、コードを何度も送らせる他人が、最初の記録を見えなくできるため。続きの要求も閲覧として記録する。期限（D6）を過ぎた行は返さない。`otp_events` は、要求のメールアドレスの `email_hash` で引く
- 1 つの値が復号できなくても全体を失敗にしないよう、値ごとに `decryptField` を呼び、だめなら「読めない」印を返す
- メールアドレスと理由は本文で受け取る（URL に入れると Vercel のログに残る）。応答は `Cache-Control: no-store`。エラーのログは、今の保守用の API と同じく種類だけにする
- `scripts/auth-investigation.sh <base-url>` を足す。トークン・メールアドレス・理由は標準入力から読み、引数・シェルの履歴・`ps` に出さない。`encryption-maintenance.sh` は本文を `--data` の引数で渡し、応答を一時ファイルに書くので、そのまま写さない。本文も `-K -` の設定（`data`。引用符とバックスラッシュをエスケープ）で渡し、応答はパイプで受けて、ファイルに書かない。続きは `nextCursor` がなくなるまで取る。セッションの User-Agent は整形していないので、表示の前に制御文字をエスケープする
- 手順は `docs/operations/auth-investigation.md` に書く（トークンの置き方・見方・片付け・結果を Issue に貼らないこと）

## D8: プライバシーポリシーの文

`src/app/privacy/page.tsx` に次を足し、最終更新日を直す。履歴を残し始めるリリース A と同時に出す。

- 「2. 収集する情報」:
  > **ログインの記録**：ログインしたときの日時、ログインの方法、IP アドレス、ブラウザの情報（種類やバージョンなど）。ログインコードの送信と入力、パスキーの登録のときの日時と IP アドレス
- 「3. 情報の利用目的」:
  > 不正ログインの防止と調査
- 「5. データの保存」:
  > ログインの記録のうち、IP アドレスとブラウザの情報は、暗号化して保存します。ログインの履歴は 90 日、ログインコードの送信と入力・パスキーの登録の記録は 30 日、ログイン中の端末の情報は、ログアウトするか期限が切れるまで残し、期限を過ぎたものは順に削除します。運営者がこれらの内容を見るのは、不正ログインの調査に必要なときだけです。

リリース A の直後は、既存の行の書き戻し（下の「本番の手順」の 3）が済むまで、「暗号化して保存」が古い行に当てはまらない。書き戻しは A の翌日に流す。

「2. 収集する情報」の、以前の Google ログインの「プロフィール画像」は、値を消すリリース B で外す。

## D9: `users.image`

- 新しい値は入らない（Google ログインは終わり、`/update-user` は閉じ、`server.ts` の hooks が本文の `image` を捨てる）。以前の値があれば、`settings/page.tsx` のアカウント欄に出る。本番に値があるかは、この設計では確かめていない（本番の DB に触らないため）。どちらでも同じ手順で済む
- リリース A で使うのをやめる: `AuthContext` の `avatarUrl`、`settings/page.tsx` の画像、`trpc/server.ts` と `DrizzleGroupRepository.findMembers` の `image` を外す。セッションの応答からは、`user.additionalFields.image` を `returned: false`・`input: false` にして外す
- リリース B の migration で値を NULL にする。列は残す（Better Auth の標準の項目で、drizzle の schema にないと書き込みの時に例外になりうる）

## DB の変更・リリースの順番・戻し方

| リリース | 段階 | migration |
|---|---|---|
| A（expand） | 1〜3 | `otp_events.ip_hash`（NULL 可）と新しいインデックス、`login_events`、`auth_record_views` |
| B（contract） | 4 | 下の 4 つ。どれも値の UPDATE と NOT NULL だけ |

どちらも、マージの前に `migrate-production.yml` を手で流す（#164）。どちらの migration も、1 つ前のコードが動いたままで当てられる。B を先に当てるのは、平文の残ったセッションを、B のコードが断る前に片付けるため。この workflow は `DROP INDEX`・`DELETE FROM` があると止まるので、B の migration には入れない（B の NOT NULL は workflow では見分けられない。A のコードがいつも `ip_hash` を書くことをレビューで確かめる）。

B の migration:

1. `otp_events.ip_hash` が NULL の行に `legacy` を入れ、NOT NULL にする。`legacy` は HMAC の値（43 文字）と重ならない。本番では 24 時間より古い行なので、回数にも影響しない（書き戻しを省いた Preview で 24 時間以内の行があれば、その行は IP ごとの上限とロックから外れる）。調査では `ip` を復号して見られる
2. `auth_sessions` の `ip_address`・`user_agent` のうち、暗号文の形でない値を NULL にする。書き戻しのもれで利用者がログインできなくなるのを防ぐ
3. `auth_verifications` の `value` のうち、暗号文の形でない行を、`identifier` は `legacy`、`value` は空文字にする。どこからも引かれなくなり、掃除（D6）で消える
4. `users.image` を NULL にする

migration に入れないもの:

- `otp_events` の古いインデックス `(email_hash, ip, kind, created_at)`: 残っても害はない（中身は暗号文）。`schema.ts` にも残し、消すのは別の Issue にする
- `rate_limits` の平文のキーの行: リリース A の後、どれかのキーの窓（60 秒）が明けたときに、Better Auth が古い行をまとめて消す（`api/rate-limiter/index.mjs` の `deleteExpiredRows`）。手順 3 で、`|` を含む行が 0 件なことを確かめる

### 本番の手順

1. リリース A を出す直前に、`auth_sessions` の `ip_address`・`user_agent` に暗号文の形（`s1.` で始まる）の値が入った行を SQL で探し、あれば消す（ふつうは 0 件）。そのあと A を出す。新しく書く値は、この時点から暗号文とハッシュになる
2. **24 時間以上待つ。** `encrypt` は `ip_hash` のない行の平文の IP も暗号化するので、すぐ流すと、その行が IP ごとの上限とロックから外れる
3. `encryption-maintenance.sh <url> encrypt` を残り 0 まで流し、`status` で、この change の列の `plaintext` と `undecryptable` が 0 なのを確かめる。`undecryptable` が 0 でなければ B に進まず、原因を調べる。`rate_limits` に `|` を含む `key` の行がないことも確かめる。Preview は省いてよい（テスト用のデータだけで、残った平文は B の migration が片付ける。`otp_events.ip` の平文は読まれず、30 日で消える）
4. リリース B を出す
5. `auth_sessions`・`otp_events`・`auth_verifications`・`rate_limits`・`users` に `VACUUM FULL` を流す（`docs/operations/encryption-keys.md` の 7 と同じ）。Neon の PITR の古い平文は、保持の期間が過ぎるのを待つ

既存の平文を期限切れに任せないのは、セッションは使っている間ずっと延び、平文が残り続けるため。

### 戻し方

| 戻す | できるか | 起きること |
|---|---|---|
| A → 前の版（B の migration の前） | できる | 前の版は、セッションの IP と User-Agent を使わないので、暗号文でも動く。`otp_events` は IP の比較が合わず、IP ごとの上限とロックが最大 24 時間ゆるむ（アドレスごとの上限・1 つのコードの 3 回・チャレンジは効く）。送ったばかりのコードは送り直しになる |
| もう一度 A に進む | できる | 戻していた間の平文の行も A は読める。24 時間待って `encrypt` を流し直す |
| B → A | できる | 影響なし |
| **B の migration を当てた後** → A より前 | **できない** | B のコードが出る前でも同じ。`ip_hash` を書かないので、コードの送信が NOT NULL で失敗し、メールのコードでログインできなくなる。`docs/operations/rollback.md` に書く |

B の 2〜4 で消した値は戻らない（画像と、書き戻しのもれの平文だけ）。

## #299 との関係

- 段階 6 の知らせのメールと、作り直しの申し込みのメールは、`users.email` をサーバーが復号して送る。この change は `users.email` に触らないので、そのまま送れる
- `last_seen_at` は変えない。ログイン履歴は 90 日で消えるので、休眠の判定には使わない
- #299 の change も data-protection の Requirement を書き換えるので、この change は既存の Requirement を MODIFIED にせず、新しい Requirement だけを足す。migration の番号がぶつかったら、develop を取り込んで作り直す

## リスク

- **`status` を見ずに B を出す**: 平文は migration の 2 で消えるので止まらないが、復号できない値のあるセッションの本人は 500 が続く。手順 3 を B の PR の確認に入れる
- **Better Auth の更新**で列の使い方が変わる: `adapter-calls.db.test.ts` に、セッションの検索に IP と User-Agent が出ないこと・検証の作成の値と、コードの送信からログインまでのふつうの流れの where に `@` を含む値が出ないこと（引き直しの where は除く。D1）・`rateLimit` の `key` が等号だけなことを足し、更新の時に気づけるようにする
- **調査用のトークンの漏れ**: メールアドレスを知っていれば、その人の IP が見える。ふだん置かないこと、別の値にすること、閲覧の記録で小さくする
