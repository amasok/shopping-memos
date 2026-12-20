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
- 鍵（Vercel の秘密の値。Production・Preview・Development で別の値）
  - `FIELD_ENCRYPTION_KEYS`: `<版>:<base64 の 32 バイト>` をカンマで並べたもの（例: `1:...,2:...`）
  - `FIELD_ENCRYPTION_ACTIVE_KEY`: 書くときに使う版
  - `EMAIL_LOOKUP_KEY`: メールの HMAC の鍵（base64 の 32 バイト）。`OTP_EVENT_HMAC_KEY` とは分ける（`otp_events` と `users` の値を突き合わせられないように）
- 鍵の確かめ: 最初に使うときに読み込み、形が違う・32 バイトでない・有効な版が一覧にない・同じ版が 2 回ある、のどれかなら例外にする（平文で書いて続けない）。値はログに出さない
- テスト・E2E・ローカルは、`src/test/setup.ts` と `scripts/e2e-local.sh` で固定のテスト用の鍵を入れる。`.env.example` には作り方（`openssl rand -base64 32`）だけを書く

## D3: 読み出し — 移行の間だけ平文も受け付ける

`encryptedText` の読み出しは、段階で次のように振る舞う（環境変数ではなく、コードで切り替える）。

| 値 | 移行の間（段階 1〜3） | 段階 4 から |
|---|---|---|
| `s1.` で始まり、復号できる | 平文を返す | 同じ |
| `s1.` で始まらない | 古い平文としてそのまま返す | 例外（`EncryptedValueError`） |
| `s1.` で始まるが、形が違う・鍵の版がない・タグが合わない | 古い平文としてそのまま返し、警告のログ（列の名前だけ。値は出さない） | 例外 |
| NULL | NULL | NULL |

移行の間に `s1.` で始まる名前（たとえば「s1.2」）をユーザーが平文で入れていても、表示は変わらない。段階 4 は、書き戻しで平文が 0 件になったのを確かめてから出す（D6）。例外は tRPC では 500 になり、値を出さない。

## D4: 書き込み — 切り替えで暗号化を始める

- 段階 1〜3 の `encryptedText` は、`FIELD_ENCRYPTION_WRITE=on` のときだけ暗号化して書く。off（既定）なら平文で書く
- 本番の順番: リリース A を off で出す（読み出しだけ暗号文に対応）→ 動くのを確かめる → on にして再デプロイ → 書き戻し。問題が出たら off にして再デプロイすれば、新しく書く値は平文に戻る（読み出しは両方に対応したまま）
- 段階 4 で切り替えを消し、いつも暗号化する
- 比較の値の落とし穴: `eq(items.name, x)` のように暗号化する列を SQL の比較に使うと、Drizzle が `x` を列の型で暗号化する（IV が乱数なので、決して一致しない）。そのため **暗号化する列を WHERE・ORDER BY・JOIN の条件に使わない**。`src/infrastructure/db/__tests__/encryptedColumns.test.ts` で、`src/` の中の `eq|ne|like|ilike|inArray|notInArray|asc|desc|orderBy` の引数に暗号化する列（`items.name` など）が出てくるところがないことを、ソースを読んで確かめる（書き戻しのモジュールだけ除く）

## D5: SQL の中身を使っている所をアプリに移す

スコープ（個人か 1 つのグループ）の行は多くても数百件なので、読んでから比べる。#298 で突き合わせは端末に移るので、名前の HMAC の列は作らない。

| 所 | 今 | これから |
|---|---|---|
| `DrizzleItemRepository.findMany` の `searchText` | `like(items.name, '%x%')` | スコープの行を読んだあと `nameSearch.matches(name, x)`（大文字・小文字を区別する部分一致。`%`・`_` は文字そのものとして扱う） |
| `DrizzleTagRepository.findMany` | `orderBy(tags.name)`（DB の照合順序） | 読んだあと `nameOrder.compare`（UTF-16 の比較。端末の DB の並びと同じ） |
| `catalogItemScope.findScopedCandidatesByNames` | `inArray(items.name, names)` | スコープの、論理削除されていない行を読み、`names` に入っている名前だけを返す |
| `catalogItemScope.deleteScopedItemsByName` | `update ... where name = x` | スコープの行を読んで ID を選び、`where id in (...) and スコープの条件` で論理削除する（同じトランザクション） |
| `DataMergeService.findOwnTagIdByName` | `eq(tags.name, name)` | このユーザーの、そのスコープのタグを読んで、名前で探す（マージの間、1 回だけ読んで Map にする） |
| `OtpEventRepository`（139 行目）・`server.ts` の `userEmail` | `eq(users.email, email)` | `eq(users.emailHash, emailLookup(email))` |
| `route.e2e.ts` の `like(users.email, '%@<E2E のドメイン>')` | E2E のユーザーをメールで探す | E2E のユーザーの ID を、作るときに決まった形（`e2e-` で始まる ID）にして、ID で探す |

`listItems.name` を読んでアプリで比べている所（`routers/catalog.ts` の除外・`shoppingCompletion.ts`）は、読み出しで復号されるのでそのまま動く。

## D5b: メールアドレス

- `users.email_hash`（`text`、一意のインデックス。リリース A では NULL を許す）を足す。値は `base64url(HMAC-SHA256(EMAIL_LOOKUP_KEY, normalizeEmail(email)))`
- `users.email` は `encryptedText` にする（D4 の切り替えで暗号化が始まる）。暗号文は毎回違うので、`users.email` の一意の制約は意味がなくなり、一意性は `email_hash` で守る
- Better Auth は、ユーザーを `email` で探す（`findOne({ model: "user", where: [{ field: "email", value }] })`）。暗号化した列では一致しないので、adapter を包む（`encryptingAdapter`）
  - user の where の `email = x` を、`emailHash = emailLookup(x)` に置き換える。リリース A の間は、まだ `email_hash` のない行のために、`email = x` も OR でつなぐ（平文で入っている行だけに当たる）。段階 4 で OR を外す
  - user の create・update で `email` があれば、`emailHash` を足す。Better Auth に `emailHash` を知らせるため、`user.additionalFields` に `emailHash`（入力に使わない・返さない）を足す
  - それ以外のモデル・where はそのまま内側の adapter に渡す
- 既存の行の `email_hash` は書き戻しで埋める（D6）。正規化した値が同じになる行が 2 つあれば、一意のインデックスで書き戻しが止まるので、その行は手で直す（今は正規化の後の値しか入れていないので、起きない見込み）
- `normalizeEmail(session.user.email)` など、セッションから読むメールは、読み出しで復号されるので変わらない

## D6: 書き戻しのバッチと保守用の API

- `backfill.ts` の処理（1 回の呼び出しで、テーブルごとに最大 `limit` 行。既定 200）
  - `encrypt`: 対象の列に、`s1.` で始まらない値がある行を ID の順に読み、暗号化して書く。書くときは `WHERE id = ? AND <列> = <読んだときの値>` にして、その間にユーザーが書き換えた値を上書きしない（一致しなければ飛ばし、次の呼び出しで拾う）
  - `email-hash`: `email_hash` が NULL の行を埋める
  - `rekey`: 有効でない版（`s1.<版>.` が `FIELD_ENCRYPTION_ACTIVE_KEY` でない）の値を、有効な版で暗号化し直す
  - `status`: 列ごとに、平文の件数・版ごとの件数・`email_hash` が NULL の件数を返す（値は返さない）
  - どれも `updated_at`・`field_modified_at` を変えない（値の中身は変わらないので、端末に pull させない）。同じ処理を何回流してもよい
  - この中だけ、暗号化する列を生の SQL（`sql` と列の名前）で比べる
- 保守用の API `POST /api/maintenance/encryption`（本文 `{ "action": "encrypt" | "email-hash" | "rekey" | "status", "limit"?: number }`）
  - `Authorization: Bearer <MAINTENANCE_TOKEN>` を `timingSafeEqual` で確かめる。`MAINTENANCE_TOKEN` が未設定・32 文字未満なら、どの要求にも 404 を返す。トークンが違えば 404（あることを知らせない）
  - 応答は件数だけ。1 回の呼び出しを 30 秒以内に終える（`statement_timeout`）
  - `scripts/encryption-maintenance.sh <base-url> <action>` が、トークンを標準入力から読み、残りが 0 になるまで呼び続ける
- **これはユーザーに決めてもらう点**（proposal の「ユーザーに決めてほしいこと」2）。GitHub Actions のワークフローにすると、鍵を GitHub の本番の環境にも置くことになり、DB の URL と鍵が同じ所にそろう。Vercel には元から両方がある

## D7: 鍵の入れ替え（版を上げる）

1. 新しい鍵を作り、`FIELD_ENCRYPTION_KEYS` に `<新しい版>:<鍵>` を足す（古い鍵は残す）。Production の値を変えて再デプロイ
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
3. `email-hash` を残り 0 まで流す
4. `FIELD_ENCRYPTION_WRITE=on` にして再デプロイ
5. `encrypt` を残り 0 まで流し、`status` で平文が 0 件なのを確かめる
6. リリース B（段階 4。マージの後の main への push の migrate で contract が当たる）
7. 後始末（下）

## 古い平文の後始末

- 書き戻しの UPDATE で、古い平文は死んだ行（dead tuple）になる。リリース B のあと、対象のテーブルに `VACUUM FULL` を流して物理的に消す（数秒の排他ロック。小さいテーブルなので、利用の少ない時間に）
- Neon の PITR（履歴の保持）には、保持の期間が過ぎるまで平文が残る（#299 の決定どおり、期限切れを待つ）。Neon の develop ブランチなど、本番から作ったブランチがあれば、作り直すか同じ書き戻しを流す
- `sync_operations.payload` の古い平文も、書き戻しで暗号文になる（#299 の決定の「移行のあとで消す」は、#299 の段で、暗号文になった行も含めて扱う）

## テストの方針

- 暗号の部品・`encryptedText`・`encryptingAdapter`・`backfill`・保守用の API は単体テスト。DB を通す所（列の型が insert・select・returning・Better Auth の adapter で効くこと、書き戻しの条件付きの UPDATE）は `*.db.test.ts`
- 既存の照合・マージ・検索・タグの一覧のテストは、テスト用の鍵と `FIELD_ENCRYPTION_WRITE=on` で流して、同じ結果になることを確かめる（`src/test/setup.ts` で既定を on にする）
- E2E は、`scripts/e2e-local.sh` で鍵と `FIELD_ENCRYPTION_WRITE=on` を入れて全部流す

## リスク

- Better Auth の内部が `email` を where 以外（並び・部分一致）で使っていると、包む層で拾えない。段階 2 の最初に、使っている API（メールの OTP・パスキー・セッション）で adapter に来る呼び出しを記録して確かめる。拾えなければ止めてリーダーに相談する
- 暗号化した列を誤って SQL で比べると、黙って 0 件になる。D4 のソースの確かめで防ぐ
- 復号の失敗（鍵の設定の誤り）で全部の読み出しが 500 になる。リリース A を off で出し、Preview で確かめてから on にする
