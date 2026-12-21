# Design: 個人情報が入りうる値の、サーバーでの暗号化（#297）

## 置き場所と依存の向き

| もの | 置き場所 | 層 |
|------|---------|----|
| 暗号の部品（鍵の読み込み・暗号化・復号・HMAC） | `src/infrastructure/crypto/fieldCipher.ts`・`keyring.ts`・`emailLookup.ts` | infrastructure（サーバーだけ。`node:crypto`） |
| 暗号化する列の型（Drizzle の `customType`） | `src/infrastructure/db/drizzle/encryptedText.ts`。`schema.ts` から使う | infrastructure |
| Better Auth の adapter を包む層 | `src/infrastructure/auth/encryptingAdapter.ts`。`server.ts` から使う | infrastructure |
| 書き戻しのバッチ（暗号化・email_hash・鍵の入れ替え） | `src/infrastructure/crypto/backfill.ts` | infrastructure |
| 保守用の API | `src/app/api/maintenance/encryption/route.ts` | app |
| 名前の照合・並び | 既存の domain の純粋関数（`catalogMatch.ts`）と、新しい `src/modules/catalog/domain/services/nameOrder.ts`（UTF-16 の比較）・`nameSearch.ts`（部分一致） | domain |

domain は暗号を知らない。復号は Drizzle の列の型の中で済むので、repository と application の層には、SQL の比較をアプリに移す変更だけが入る。

## D1: 列の持ち方 — 同じ列の値を暗号文に置き換える

Issue の案は「暗号文の列を足す → 書き戻す → 平文の列を消す」。この案では、
- 書き込みの 20 か所余り（repository・`SyncPushService` の汎用の更新・`DataMergeService`・Better Auth）で、平文と暗号文の両方を書く（二重書き）
- `sync.pull` などで行をそのまま返す所から、平文の列を落とす
- 平文の列を消す contract が、全部の列にいる

同じ列（型は `text` のまま）に暗号文を入れれば、これらが要らない。Drizzle の列の型を `encryptedText` に替えると、書くときに暗号化し、読むときに復号するので、`select()`・`insert()`・`update().set()` を使う所はそのまま動く（Better Auth の drizzle adapter も Drizzle の列を通る。段階 2 の最初に確かめる）。

| | 同じ列で置き換える（採る） | 列を足す（Issue の案） |
|-|-|-|
| DB の変更 | `users.email_hash` だけ | 暗号文の列 12 本・CHECK・平文の列の削除 |
| 二重書き | 要らない | 段階の間ずっと要る |
| 移行の間の読み出し | 平文と暗号文が混ざる（先頭で見分ける。D3） | 列で分かれる |
| 前の版のコードに戻す | 暗号化を始めたあとは、リリース A より前の版には戻せない（暗号文を読めない）。リリース A の中では、書き込みの切り替え（D4）を off にして止められる | 二重書きの間は戻せる |

戻せる範囲は D4 の切り替えで補う。**これはユーザーに決めてもらう点**（proposal の「ユーザーに決めてほしいこと」1）。

## D2: 暗号文の形と鍵

- 方式: AES-256-GCM、IV は 12 バイトの乱数、タグは 16 バイト。平文は UTF-8
- 暗号文: `s1.<鍵の版>.<base64url(IV ‖ 暗号文 ‖ タグ)>`。`s1` は「サーバーの鍵による方式 1」。鍵の版は 1 以上の整数
  - 鍵の版は**値ごとに**先頭に持つ（Issue の「鍵の版を行に持つ」を、列ではなく値で満たす）。1 つの行に暗号化した列が複数あり、入れ替えの途中で列ごとに版が違ってもよいため
  - #299 では、端末で暗号化した値を別の方式の名前（例: `e1`）で同じ列に入れられる。#297 では `s1` 以外を知らない方式として断る（D3）
- AAD: `shopping-memos:<テーブル>.<列>`（例: `shopping-memos:items.memo`）。ある列の暗号文を別の列に移しても復号できない。行の ID は入れない（Drizzle の列の型は行の ID を知らない。同じ列の別の行への付け替えは、DB に書ける攻撃者の話なので対象外）
- 鍵（Vercel の秘密の値。Production と Preview は同じ値、Development・ローカルは別の値。段階 1 の後に決めた: Vercel の `DATABASE_URL` の項目が共通で、Preview がつながる Neon の develop ブランチは本番から作られているため。鍵を分けると Preview で本番の暗号文を読めない）
  - `FIELD_ENCRYPTION_KEYS`: `<版>:<base64 の 32 バイト>` をカンマで並べたもの（例: `1:...,2:...`）
  - `FIELD_ENCRYPTION_ACTIVE_KEY`: 書くときに使う版
  - `EMAIL_LOOKUP_KEY`: メールの HMAC の鍵（base64 の 32 バイト）。`OTP_EVENT_HMAC_KEY` とは分ける（`otp_events` と `users` の値を突き合わせられないように）
- 鍵の確かめ: `src/infrastructure/auth/env.ts`・`startup.ts` の形に合わせて、起動時と最初に使うときに確かめる。形が違う・32 バイトでない・有効な版が一覧にない・同じ版が 2 回ある、のどれかなら例外にする（平文で書いて続けない）。書き込みの切り替え（D4）が off でも確かめる（on にした時に初めて誤りに気づかないように）。`VERCEL_ENV` が `production` か `preview` なら、テスト用・CI 用に決めた鍵を断る（Preview の DB は本番から作った Neon のブランチのことがあるため）。値はログに出さない
- 鍵（`FIELD_ENCRYPTION_KEYS`・`EMAIL_LOOKUP_KEY`）と `MAINTENANCE_TOKEN` は、Vercel の Sensitive の環境変数にする（画面と API から値を読み戻せないように）
- テスト・E2E・ローカルは、`src/test/setup.ts`・`scripts/e2e-local.sh`・`scripts/test-db.sh` で固定のテスト用の鍵を入れる。CI の E2E（`.github/workflows/ci.yml` の main への PR の E2E・`sw-e2e.yml`）にも、`OTP_EVENT_HMAC_KEY` と同じように CI 用の鍵を直接書く。`.env.example` には作り方（`openssl rand -base64 32`）だけを書く
- AAD の出どころは 1 つにする: `encryptedText(<SQL のテーブル名>, <SQL の列名>)` で列を作り、AAD・書き戻しの対象の一覧・D4 のソースの確かめは、どれも schema の `encryptedText` の列から集める。「すべての `encryptedText` の AAD が、その列の SQL のテーブル名・列名と同じ」をテストで確かめる

## D3: 読み出し — 移行の間だけ平文も受け付ける

`encryptedText` の読み出しは、段階で次のように振る舞う（環境変数ではなく、コードで切り替える）。

「暗号文の形か」は 1 つの関数 `isEnvelope(value)` で決め、読み出し・書き戻し・`status` のすべてで使う。形は `^s1\.[1-9][0-9]*\.[A-Za-z0-9_-]+$` で、本体を base64url から戻すと 28 バイト（IV 12 ＋ タグ 16）以上のもの。

| 値 | 移行の間（段階 1〜3） | 段階 4 から |
|---|---|---|
| 暗号文の形で、復号できる | 平文を返す | 同じ |
| 暗号文の形でない（「s1.2」のような平文を含む） | 古い平文としてそのまま返す | 例外（`EncryptedValueError`） |
| 暗号文の形だが、鍵の版がない・タグが合わない | **例外**（移行の間も平文として返さない） | 例外 |
| NULL | NULL | NULL |

- 暗号文の形なのに復号できない値を平文として返すと、鍵の設定の誤りのときに、端末がその暗号文の文字列を名前として写し（リストへの追加・マージ）、暗号化し直して元の値が失われる。そのため移行の間も例外にする
- 例外のログには列の名前だけを出し、値は出さない。同じ列のログは 1 分に 1 回にまとめる
- 例外は tRPC では 500 になり、値を出さない
- 段階 4 は、書き戻しの `status` で「平文の件数」と「暗号文の形だが復号できない件数」の両方が 0 なのを確かめてから出す（D6）

## D4: 書き込み — 切り替えで暗号化を始める

- 段階 1〜3 の `encryptedText` は、`FIELD_ENCRYPTION_WRITE=on` のときだけ暗号化して書く。off（既定）なら平文で書く。**ただし off でも、`isEnvelope(value)` が真の値（暗号文の形をした入力）は暗号化して書く**。そのまま書くと、利用者が `s1.1.` ＋ base64url の名前を作るだけで「暗号文の形で復号できない値」が DB に残り、D3 のとおりそのスコープの一覧と sync.pull が例外で止まり続ける（グループなら 1 人で全員の同期を止められ、`status` も 0 にならない）
- 本番の順番: リリース A を off で出す（読み出しだけ暗号文に対応）→ 動くのを確かめる → on にして再デプロイ → 書き戻し。問題が出たら off にして再デプロイすれば、新しく書く値は平文に戻る（読み出しは両方に対応したまま）
- 段階 4 で切り替えを消し、いつも暗号化する
- 比較の値の落とし穴: `eq(items.name, x)` のように暗号化する列を SQL の比較に使うと、Drizzle が `x` を列の型で暗号化する（IV が乱数なので、決して一致しない）。生の `sql` テンプレート（`${items.name} = ${x}`）では逆に `x` が暗号化されず、やはり一致しない。そのため **暗号化する列を WHERE・ORDER BY・GROUP BY・DISTINCT・JOIN の条件と、生の `sql` の中に使わない**。`src/infrastructure/db/__tests__/encryptedColumns.test.ts` で、schema から集めた暗号化する列（`items.name` など）が、`src/` の中の `eq|ne|like|ilike|inArray|notInArray|asc|desc|orderBy|groupBy|selectDistinct` の引数と `sql\`` のテンプレートの中に出てこないことを、ソースを読んで確かめる（書き戻しのモジュール `backfill.ts` と、メールで引く `emailLookup.ts` だけ除く。この 2 つも、値は `sql` テンプレートのプレースホルダで渡し、`sql.raw` は使わない）。別名の変数や `table[field]` は拾えないので、レビューで見る

## D5: SQL の中身を使っている所をアプリに移す

スコープ（個人か 1 つのグループ）の行は多くても数百件なので、読んでから比べる。#298 で突き合わせは端末に移るので、名前の HMAC の列は作らない。

| 所 | 今 | これから |
|---|---|---|
| `DrizzleItemRepository.findMany` の `searchText` | `like(items.name, '%x%')` | スコープの行を読んだあと `nameSearch.matches(name, x)`（大文字・小文字を区別する部分一致。`%`・`_` は文字そのものとして扱う） |
| `DrizzleTagRepository.findMany` | `orderBy(tags.name)`（DB の照合順序） | 読んだあと `nameOrder.compare`（UTF-16 の比較。端末の DB の並びと同じ） |
| `catalogItemScope.findScopedCandidatesByNames` | `inArray(items.name, names)` | スコープの、論理削除されていない行を読み、`names` に入っている名前だけを返す |
| `catalogItemScope.deleteScopedItemsByName` | `update ... where name = x`（行のロックのあとで条件を見直す） | 同じトランザクションで、スコープの論理削除されていない行を `SELECT … FOR UPDATE` で読んでロックし、復号した名前で ID を選んでから、`where id in (...) and スコープの条件` で論理削除する。読んだあとに別の要求が名前を変えた行は、ロックで待たされた側が新しい名前で選び直すので消さない |
| `DataMergeService.findOwnTagIdByName` | `eq(tags.name, name)`（1 件ごとに引く） | マージの最初に、このユーザーのそのスコープのタグを読んで「名前 → ID」の Map にする。`insertTag`・`createTagWithNewId` が成功したら Map に足す（SAVEPOINT が巻き戻った分は足さない）。ゲストに同じ名前のタグが 2 つあっても、サーバーのタグは 1 つになる（今と同じ） |
| `OtpEventRepository.notifyOnce`（139 行目） | `eq(users.email, email)` | `findUserIdByEmail`（D5b）で引く |
| `route.e2e.ts` の `like(users.email, '%@<E2E のドメイン>')` と `eq(users.email, email)`（345 行目） | E2E のユーザーをメールで探す | ユーザーを読んで復号したアドレスを、アプリで E2E のドメインと比べて ID を集める（E2E のビルドの、実行ごとの DB だけで動くので件数は小さい。ユーザーはログインの画面から作られ、ID の形を決められないため）。1 人を探す所は `findUserIdByEmail` |

`listItems.name` を読んでアプリで比べている所（`routers/catalog.ts` の除外・`shoppingCompletion.ts`）は、読み出しで復号されるのでそのまま動く。

## D5b: メールアドレス

- `users.email_hash`（`text`、一意のインデックス。リリース A では NULL を許す）を足す。値は `base64url(HMAC-SHA256(EMAIL_LOOKUP_KEY, normalizeEmail(email)))`
- `users.email` は `encryptedText` にする（D4 の切り替えで暗号化が始まる）。暗号文は毎回違うので、`users.email` の一意の制約は意味がなくなり、一意性は `email_hash` で守る
- メールでユーザーを探す所は、1 つの関数 `findUserIdByEmail(executor, email)`（`src/infrastructure/crypto/emailLookup.ts`）にまとめる。列の型を通らない生の SQL（値は `sql` テンプレートのプレースホルダで渡し、`sql.raw` は使わない）で、`WHERE email_hash = <HMAC> OR (email_hash IS NULL AND email = <正規化したアドレス>)` を引く（後ろの OR は、書き戻しの前の平文の行のため。生の SQL なので値は暗号化されず、`FIELD_ENCRYPTION_WRITE` が on でも平文の行に当たる）。段階 4 で OR を外す
- Better Auth は、ユーザーを `email` で探す（`findOne({ model: "user", where: [{ field: "email", value }] })`。adapter は `eq(列, 値)` を組み立てるので、暗号化した列では一致しない）。そのため adapter を包む（`encryptingAdapter`）
  - user の where に `email = x` があれば、先に `findUserIdByEmail(x)` で ID を引き、where を `id = <ID>` に置き換えて内側の adapter に渡す（見つからなければ、内側を呼ばずに「なし」を返す）
  - user の create・update で `email` があれば、`emailHash` を足す。Better Auth に `emailHash` を知らせるため、`user.additionalFields` に `emailHash`（入力に使わない・返さない）を足す
  - それ以外のモデル・where はそのまま内側の adapter に渡す
- 既存の行の `email_hash` は書き戻しで埋める（D6）。正規化した値が同じになる行が 2 つあれば、一意のインデックスで書き戻しが止まるので、その行は手で直す（今は正規化の後の値しか入れていないので、起きない見込み）
- `normalizeEmail(session.user.email)` など、セッションから読むメールは、読み出しで復号されるので変わらない

## D6: 書き戻しのバッチと保守用の API

- `backfill.ts` の処理（1 回の呼び出しで、テーブルごとに最大 `limit` 行。既定 200、上限 1000）
  - **読み・比べ・書きのすべてを生の SQL で行い、Drizzle の `encryptedText` を通さない**（通すと、暗号文をもう一度暗号化するか、切り替えが off なら平文のまま書き戻してしまう）。暗号化は `fieldCipher` を直接呼び、切り替えに関係なく行う。ただし `encrypt` は、`FIELD_ENCRYPTION_WRITE` が off なら断る（新しく書く値が平文のままなので、終わらない）
  - 1 行ごとに自動コミットで書く（多くの行を 1 つのトランザクションで更新すると、sync.push のロックの順番と逆になり、デッドロックが起きうる）
  - `encrypt`: 対象の列に `isEnvelope` でない値がある行を ID の順に読み、暗号化して書く。書くときは `WHERE id = ? AND <列> = <読んだときの値>` にして、その間にユーザーが書き換えた値を上書きしない（一致しなければ飛ばし、件数で返す）
  - `email-hash`: `email_hash` が NULL の行を埋める。書くときは `WHERE id = ? AND email_hash IS NULL AND email = <読んだ値>` にする（その間に書き換えられた行は飛ばす）。一意の制約に当たった行も飛ばし、それぞれ件数で返す（手で直す）
  - `rekey`: 有効でない版の値を、有効な版で暗号化し直す。書くときは `WHERE id = ? AND <列> = <読んだ暗号文>` にして、その間にユーザーが書き換えた値を上書きしない（飛ばして件数で返す）
  - `status`: 列ごとに、平文の件数・版ごとの件数・暗号文の形だが復号できない件数・`email_hash` が NULL の件数を返す（値は返さない）
  - どれも `updated_at`・`field_modified_at` を変えない（値の中身は変わらないので、端末に pull させない）。同じ処理を何回流してもよい
  - 段階 4 で決めたこと: `encrypt` は残す（平文が 0 件なら何もしない。書き戻す前のバックアップやブランチを戻したときの直しに使う。「切り替えが off なら断る」は切り替えを消したので外す）。`email-hash` は外す（`email_hash` が NOT NULL になり埋める行がなく、DB のテストでも試せない。migration の前の DB はリリース A のコードで流す）
- 保守用の API `POST /api/maintenance/encryption`（本文 `{ "action": "encrypt" | "email-hash" | "rekey" | "status", "limit"?: number }`）
  - `Authorization: Bearer <MAINTENANCE_TOKEN>` を、両方の SHA-256 の値どうしの `timingSafeEqual` で確かめる。`MAINTENANCE_TOKEN` が未設定・32 文字未満なら、どの要求にも 404 を返す。トークンが違えば 404（あることを知らせない）
  - トークンが合ったうえで、知らない action・本文の形の誤り・`limit` が 1〜1000 でないときは 400
  - 応答は件数だけ。route の `maxDuration` は 60 秒、SQL は `statement_timeout` 30 秒
  - 失敗したら、中身のない 500 を返す。Drizzle のエラーはメッセージと params に読んだ平文を含むので、ログにはエラーの種類とテーブル・列の名前だけを出し、メッセージ・params・`cause` は出さない。tRPC の `src/app/api/trpc/[trpc]/route.ts` の `onError` が `error.cause` をログに出している所も、同じく params を出さない形にする
  - `scripts/encryption-maintenance.sh <base-url> <action>` が、`<base-url>` が `https://` でなければ（`http://localhost`・`http://127.0.0.1` を除く）止め、トークンを標準入力から読み、curl の引数には置かず（`-K -` で渡し、ps に出さない）、残りが 0 になるまで呼び続ける。1 回の呼び出しで何も進まなければ止めて、残りと飛ばした件数を出す
- **これはユーザーに決めてもらう点**（proposal の「ユーザーに決めてほしいこと」2）。GitHub Actions のワークフローにすると、鍵を GitHub の本番の環境にも置くことになり、DB の URL と鍵が同じ所にそろう。Vercel には元から両方がある

## D7: 鍵の入れ替え（版を上げる）

1. 新しい鍵を作り、`FIELD_ENCRYPTION_KEYS` に `<新しい版>:<鍵>` を足す（古い鍵は残す）。Production と Preview の値を変えて再デプロイ
2. `FIELD_ENCRYPTION_ACTIVE_KEY` を新しい版にして再デプロイ。新しく書く値は新しい版になる
3. `encryption-maintenance.sh <url> rekey` を残りが 0 になるまで流し、`status` で古い版が 0 件なのを確かめる
4. `FIELD_ENCRYPTION_KEYS` から古い鍵を消して再デプロイ

- 古い鍵が漏れたときも同じ手順にする。ただし、古い鍵で暗号化したバックアップ（PITR）は、保存期間が過ぎるまで読める
- 1 と 2 を分けるのは、デプロイの途中で古いインスタンスが新しい版の値を読めないことがないようにするため
- `EMAIL_LOOKUP_KEY` は入れ替えを予定しない。入れ替えるときは、新旧の 2 つの鍵で引く adapter の変更と、`email_hash` の計算し直しのバッチを別に作る
- 手順は `docs/operations/encryption-keys.md` に書く（段階 3）

## DB の変更とリリースの順番

| リリース | 段階 | migration | 種類 | 当て方 |
|---|---|---|---|---|
| A | 1〜3 | `users.email_hash text`（NULL 可）と一意のインデックス `users_email_hash_idx` | expand | マージの前に `migrate-production.yml` を手動で（#164） |
| B | 4 | `users.email` の一意の制約を外す、`users.email_hash` を NOT NULL | contract（制約の削除・NOT NULL） | main への push の migrate。リリース A のコードはこの制約を使わない（email_hash はいつも書く） |

本番の手順（ユーザーが流す）:

1. Vercel の Production・Preview に鍵と `MAINTENANCE_TOKEN` を置く（`FIELD_ENCRYPTION_WRITE` は置かない＝off）
2. リリース A（migrate を先に当ててからマージ）。Preview（develop）でも同じ順に確かめる
3. `email-hash` を残り 0 まで流し、`status` で `email_hash` が NULL の件数が 0 なのを確かめる（4 の前に必ず。スクリプトは 0 でなければ止まる）
4. `FIELD_ENCRYPTION_WRITE=on` にして再デプロイ
5. `encrypt` を残り 0 まで流し、`status` で「平文」と「暗号文の形だが復号できない」の件数が両方 0 なのを確かめる
6. Preview（Neon の develop ブランチ。鍵は本番と同じ）でも 3〜5 を済ませる。各自のローカルの DB も、段階 4 を取り込む前に書き戻す
7. リリース B（段階 4。マージの後の main への push の migrate で contract が当たる）
8. 後始末（下）

本番から作った Neon のブランチを、別の鍵の環境（Preview など）で使わない（復号できず、移行の間も例外になる）。

## 古い平文の後始末

- 書き戻しの UPDATE で、古い平文は死んだ行（dead tuple）になる。リリース B のあと、対象のテーブルに `VACUUM FULL` を流して物理的に消す（数秒の排他ロック。小さいテーブルなので、利用の少ない時間に）
- Neon の PITR（履歴の保持）には、保持の期間が過ぎるまで平文が残る（#299 の決定どおり、期限切れを待つ）。Neon の develop ブランチなど、本番から作ったブランチがあれば、作り直すか同じ書き戻しを流す
- `sync_operations.payload` の古い平文も、書き戻しで暗号文になる（#299 の決定の「移行のあとで消す」は、#299 の段で、暗号文になった行も含めて扱う）

## テストの方針

- 暗号の部品・`encryptedText`・`encryptingAdapter`・`backfill`・保守用の API は単体テスト。DB を通す所（列の型が insert・select・returning・Better Auth の adapter で効くこと、書き戻しの条件付きの UPDATE）は `*.db.test.ts`
- 既存の照合・マージ・検索・タグの一覧のテストは、テスト用の鍵と `FIELD_ENCRYPTION_WRITE=on` で流して、同じ結果になることを確かめる（`src/test/setup.ts` で既定を on にする）
- E2E は、`scripts/e2e-local.sh` で鍵と `FIELD_ENCRYPTION_WRITE=on` を入れて全部流す

## リスク

- Better Auth の内部が `email` を where の等号以外（並び・部分一致）で使っていると、包む層で拾えない。段階 2 の最初に、使っている API（メールの OTP・パスキー・セッション）で adapter に来る呼び出しを記録して確かめる。拾えなければ止めてリーダーに相談する
- 暗号化した列を誤って SQL で比べると、黙って 0 件になる。D4 のソースの確かめで防ぐ
- 復号の失敗（鍵の設定の誤り）で全部の読み出しが 500 になる。リリース A を off で出し、Preview で確かめてから on にする
