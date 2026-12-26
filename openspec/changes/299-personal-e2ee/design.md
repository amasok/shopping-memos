# Design: 個人のデータの E2EE（#299）

移行は `design-migration.md`、端末の IndexedDB の暗号化は `design-local.md`、鍵をなくしたときは `design-recovery.md`、移行しない利用者のデータの削除は `design-dormant.md` に分けた。この文書は、鍵・PRF・列と検証・鍵をなくしたとき・段階・#300 と #304 への広げ方を扱う。

前提: #62 O11（サーバーファーストの経路の削除）と #298 段階 3（版 1 の同期を断る）が済んでから実装を始める。サーバーが個人のデータの名前を読む処理は、そのときには残っていない。

## 置き場所と依存の向き

| もの | 置き場所 | 層 |
|------|---------|----|
| 暗号の部品（鍵の生成・包む・解く・値の暗号化と復号・HKDF・復旧キーの形） | `src/modules/e2ee/domain/crypto/*.ts` | domain（WebCrypto の `crypto.subtle` だけを使う。ブラウザと Node の両方で動く。Dexie・Drizzle・tRPC を import しない） |
| 値の形の判定（`isE1Envelope`）・列ごとの大きさの上限 | `src/shared/schemas/e2ee.ts` | shared（サーバーの検証と端末で共用） |
| 端末の鍵の管理（鍵の準備・解除・置き場所・期限） | `src/modules/e2ee/application/client/*.ts`、Dexie の表は `src/lib/db/index.ts` | application（端末）。infrastructure の Dexie を repository の interface 越しに使う |
| PRF を呼ぶ所 | `src/modules/e2ee/infrastructure/webauthnPrf.ts`（`authClient.passkey`・`signIn.passkey` を包む） | infrastructure |
| サーバーの鍵の置き場と API | `src/modules/e2ee/infrastructure/DrizzleKeySetRepository.ts`、`src/infrastructure/trpc/routers/e2ee.ts` | infrastructure |
| 同期の検証 | `src/modules/sync/application/pushPatches.ts`・`SyncPushService.ts`・`DataMergeService.ts` | application。`shared/schemas/e2ee.ts` を使う |
| 画面 | `src/components/features/e2ee/*`、設定画面、`LoginForm.tsx`・`PasskeyPrompt.tsx`・`PasskeySection.tsx` | UI |

依存の向き: sync → e2ee（shared の形の判定だけ）。e2ee は catalog・shopping を知らない。どの列を暗号化するかは、e2ee の domain に「テーブル・列の一覧」として持ち、端末の repository が使う。

## D1: 鍵の階層と形

```
パスキーごとの PRF の出力 ─HKDF→ KEK(passkey, credentialId) ─┐
復旧キー（128 ビット）     ─HKDF→ KEK(recovery)              ─┤ 包む（AES-256-GCM）
                                                              ▼
                                       アカウントの鍵 AK（32 バイト、世代 g）
                                                              │ HKDF で wrapKey と authKey を導く
                                                              │ wrapKey で包む
                                                              ▼
                                  個人のデータの鍵 DK（32 バイト、版 p<g>）
                                                              │ 暗号化
                                                              ▼
                                  値 e1.p<g>.<base64url(IV ‖ 暗号文 ‖ タグ)>
```

- **AK を間に置く理由**: パスキーや復旧キーの出し入れは AK の包みだけを替えればよく、データの鍵に触れない。MCP（#304）には DK だけを渡し、AK（ほかの包みを作れる鍵）は渡さない。#300 では AK で利用者の鍵の組（ECDH の秘密鍵）を包む
- **世代（generation）**: 利用者ごとの整数。鍵の準備で 1、「個人のデータを消して作り直す」（D6）で 1 つ上げる。AK と DK の版は世代と同じ数にする（入れ替えの手順はこの change では作らないが、値・包みのどれも版を持つので、後から DK だけ版を上げられる）。世代を上げると、古い鍵で書いた値をサーバーが断る（design-migration.md の「サーバーの検証」）。ほかの端末に残った古い鍵で新しいデータを書かないため
- **値の形** `e1.p<版>.<本体>`: AES-256-GCM、IV は 12 バイトの乱数、タグは 16 バイト、平文は UTF-8。AAD は `shopping-memos:e1:<テーブル>.<列>:<行の ID>`。行の ID を入れるのは、#297 と違い、ここではサーバーが攻撃者の側にいるため（別の行・別の列の値に付け替えられても、復号で気づく）。`p` は個人の鍵。#300 はグループの鍵に別の印（例 `g<鍵の ID>`）を使う
- **包み** `w1.<base64url(IV ‖ 暗号文 ‖ タグ)>`: AES-256-GCM。AAD は `shopping-memos:w1:<利用者 ID>:<種類>:<参照>:<中身>:<版>`（例: `…:passkey:<credentialId>:account:1`、`…:account:account:data:1`）。別の利用者・別のパスキーの包みに差し替えても解けない
- **KEK の導き方**: HKDF-SHA256。PRF は `info = "shopping-memos/e2ee/kek/passkey/v1"`、`salt = 利用者 ID`。復旧キーは `info = ".../recovery/v1"`、`salt = 利用者 ID`。PRF の出力と復旧キーは十分な乱数なので、遅い KDF（PBKDF2 など）は使わない
- **復旧キー**: 16 バイトの乱数と、打ち間違いを見つける 2 バイト（SHA-256 の先頭）を Crockford の base32 にして、4 文字ずつ区切って見せる。端末にもサーバーにも置かない（包みだけを置く）。作り直すと古い復旧キーの包みを消す
- **サーバーの表**（expand。`src/infrastructure/db/drizzle/schema.ts`）
  - `e2ee_key_sets`: `user_id`（主キー、users を cascade）・`generation`・`auth_key_hash`（下の「鍵を持つことの証し」）・`created_at`・`encryption_started_at`・`migrated_at`（どちらも NULL 可。design-migration.md）・`reset_requested_at`・`reset_execute_after`・`reset_cancelled_at`（作り直しの申し込み。design-recovery.md）
  - `e2ee_key_wraps`: `id`・`user_id`・`kind`（`passkey`・`recovery`・`account`）・`ref`（credentialId・`recovery`・`account`）・`target`（`account`・`data`）・`target_version`・`wrapped`（`w1.`、512 文字まで）・`created_at`・`deleted_at`（論理削除。30 日残す）。一意は、消していない行の (`user_id`, `kind`, `ref`, `target`, `target_version`)
  - `account` の種類は「AK から導いた wrapKey で包んだ DK」。サーバーには `w1.` の包みしかなく、どの鍵も読めない。包みは秘密ではないが、自分の分だけを返す
- **AK から導く鍵**: AK そのものは暗号の処理（AES-GCM の鍵）に直接使わず、HKDF の入力にだけ使う。DK（と、#300 の利用者の秘密鍵）を包む鍵は `wrapKey = HKDF(AK, info = "shopping-memos/e2ee/wrap/v1", salt = 利用者 ID)`。用途ごとに鍵を分け、同じ鍵を 2 つの用途に使わない
- **鍵を持つことの証し（authKey）**: `authKey = HKDF(AK, info = "shopping-memos/e2ee/auth/v1", salt = 利用者 ID)`。サーバーには `SHA-256(authKey)` だけを置き、比べるときは定数時間で比べる（`crypto.timingSafeEqual`）。`authKey` は要求のログ・エラーの文言・Sentry などに出さない（tRPC の入力のログから外す）。包みの追加・差し替え・削除（パスキーの削除に伴うものを除く）は、要求に `authKey` を入れたときだけ受け付ける。サーバーは包みの中身を確かめられないので、メールを読めるだけの人やバグのある端末が、正しい包みを壊れた値に差し替えたり消したりして、利用者に鍵をなくさせないため（design-recovery.md）
- **鍵を端末で作る**: 鍵の準備（design-recovery.md の流れ）で、端末が AK・DK を `crypto.getRandomValues` で作り、包みを作って `e2ee.setup` で送る。サーバーは、1 つのトランザクションで `e2ee_key_sets`（まだなければ）とすべての包みを入れ、復旧キーの包みと `account` の包みがそろっていなければ断る（開けない鍵の組を残さない）
- **同時の準備**: 2 台が同時に準備したら、後から来た端末は自分の鍵を捨てて、サーバーの鍵を開きにいく。端末は、復旧キーを見せる直前に `getKeySet` で鍵の組がまだないことを確かめ、`setup` で負けたら「先ほど表示した復旧キーは使われません。破棄してください」と出してから解除へ進む（データの暗号化は、準備がサーバーで通ってから始める）
- **サーバーの順番**: 利用者の状態を読む要求（sync.push・sync.merge・`e2ee` の書き込み）は、`e2ee_key_sets` の行を `SELECT … FOR UPDATE` で取ってから進め、同じ利用者の要求を順に当てる（design-migration.md の `completeMigration` と push の競合を防ぐ）

### #300 への広げ方
- 利用者の鍵の組（ECDH P-256。WebCrypto で広く使える）を作り、秘密鍵を wrapKey で包んで `e2ee_key_wraps`（`kind = account`、`target = user-keypair`）に置き、公開鍵はサーバーに平文で置く
- グループの鍵は、メンバーの公開鍵ごとに包む。値は `e1.g<鍵の ID>.<本体>`。この change の値の形・包みの表・AK の位置は、そのまま使える
- グループを消すと行の `group_id` が NULL になる（`onDelete: set null`）。その行は個人の行として扱い、平文なら移行の対象になる（design-migration.md の「移行の対象」）。#300 の後は、グループの鍵で書いた値を個人の鍵で書き直す手順が要る（#300 で決める）

### #304 への広げ方
- MCP のトークン T（32 バイトの乱数）を端末で作り、`KEK(mcp) = HKDF(T, info = ".../mcp/v1", salt = トークンの ID)` で **DK** を包む（AAD は `kind = mcp`、`ref = トークンの ID`、`target = data`）。サーバーは T から導いた証しの値のハッシュだけを持つ
- **置き場所は、はじめの案の `e2ee_key_wraps` から、#304 の表 `mcp_tokens` に変わった**。`e2ee_key_wraps` の包みは消しても 30 日残り、本人の全端末に返るが、MCP の包みは取り消したらすぐ消し、端末に返さないため（`openspec/changes/archive/2026-12-26-304-mcp-server/design.md` の D2）
- MCP の要求の間だけ、サーバーが T から KEK を導いて DK を解き、`domain/crypto` の同じ関数（WebCrypto。Node でも動く）で値を読み書きする。AAD の作り方も同じ関数を使う
- トークンを失効したら、その包みを消す。DK の版を上げたら（世代の更新を含む）、MCP の包みはすべて消し、作り直してもらう（T をどこにも置かないので、包み直せない）
- MCP を有効にした利用者は、MCP の要求の間だけ、サーバーで DK が解かれ、中身が平文になる。この間は E2EE の約束（サーバーでは読めない）が弱まる。そのことを #304 の設定画面の説明と文書に書く（#304 で扱う。12/20 の決定どおり）
- この change で確かめること: 包みの表が `kind`・`target` で広げられること、domain の暗号の部品が Node でも動くこと（テストを Node の環境で流す）

## D2: PRF の使い方

- `@better-auth/passkey` 1.7.25 の端末側は、`signIn.passkey` と `passkey.addPasskey` の `extensions` を、サーバーの options に混ぜて `@simplewebauthn/browser` 13.3 の `startAuthentication`・`startRegistration` にそのまま渡す。`returnWebAuthnResponse: true` で `webauthn.clientExtensionResults` を受け取れる。サーバーへの検証の要求からは `clientExtensionResults` を抜いて送る（PRF の出力はサーバーに届かない）。ソース（`dist/client.mjs`）で確かめた。差し替えは要らない
- 入れる値: `extensions: { prf: { eval: { first: PRF_SALT } } }`。`PRF_SALT` はアプリで固定の 32 バイト（`SHA-256("shopping-memos/e2ee/prf/v1")`）。`evalByCredential` は `allowCredentials` が要り、ログイン前（どのパスキーか分からない）に使えないので使わない。パスキーごとに PRF の出力は違うので、塩が固定でも KEK はパスキーごとに違う
- **PRF が使えるか**は、`clientExtensionResults.prf.results.first` が 32 バイトで返ったかだけで決める（`enabled` や対応の表明は見ない）。登録で返らず認証で返る提供元（Samsung Pass）があるので、登録で返らなくても、次の認証で返れば、そのときに包みを作る
- **ログイン**: `LoginForm` のパスキーのログインで PRF を一緒に求める。返った credentialId の包みがあれば、そのまま鍵を開く（パスキーの確かめは 1 回）。メールのコードでログインしたときは、ログインの後に「パスキーで開く」（`navigator.credentials.get`。`allowCredentials` は包みのあるパスキー、challenge は端末の乱数で、サーバーには送らない）か「復旧キーで開く」を出す
- **解除はサーバーなしで動く**: 包みは端末にも写しておき（design-local.md）、PRF の値で解く。正しい AK かは、GCM のタグで分かる。オフラインでも開ける
- **パスキーが複数**: 包みはパスキーごとに作る。別の提供元のパスキーでも、PRF が返れば使える
- **PRF のない認証器**: 包みを作れない。そのパスキーではログインはできるが、鍵は復旧キーで開く。設定画面のパスキーの一覧に「鍵を開けない」と出す
- **パスキーを足す**: 登録で PRF が返り、端末で AK を持っていれば（design-recovery.md の「鍵を開く道と、包みを作れる道」）、すぐ包みを作る。AK がなければ、既存のパスキーか復旧キーで開いてもらってから作る。開いたときに、そのログインで使ったパスキーに包みがなければ、そのとき作る
- **パスキーを消す**: `passkeyHooks.ts` の削除のところで、同じ credentialId の包みも同じトランザクションで論理削除する（30 日残す。パスキーの削除は auth の 10 分以内のセッションの規則と通知のメールのまま）
- **PRF は返ったのに包みが解けない**（提供元の移し替えなどで値が変わった）: そのパスキーでは開けないと出して復旧キーへ進め、開いた後にそのパスキーの包みを作り直す
- **対応状況**（2026-12 時点。下調べと二次資料。実機での確かめは段階 2 の E2E と手動の確認で行う）: iCloud キーチェーン（iOS 18 以降。18.0〜18.3 は別端末の QR で不具合の報告）・Google パスワードマネージャー（Android・Chrome）・1Password・Windows Hello（2026-02 の更新以降）は返る。Bitwarden は返らないことがある。Samsung Pass は認証でだけ返る。同じパスキーなら端末をまたいでも同じ値になるのが仕様の前提（同じ秘密から導くため）だが、実機での確かめは段階 2 で行う

## D3: 暗号化する列と、サーバーの検証

**対象**: `items.name`・`items.memo`・`tags.name`・`shopping_lists.name`・`shopping_lists.location`・`list_items.name`・`list_items.memo` の、個人の行（`group_id` が NULL の行。`list_items` は親のリストが個人のリストかで決める。design-migration.md の「移行の対象」）。ほかの列（数量・チェック・時刻・`tag_ids`）は暗号化しない（サーバーの同期の判定に使うため）。

- **#297 との関係**: `e1.` の値も、サーバーは今の `encryptedText` でもう一度 `s1.` に包んで保存する（`s1.<版>.<base64url( 暗号化("e1.…") )>`）。#297 の不変（DB の列はいつも `s1.`、`status` の平文の件数、`rekey`）は変わらない。二重になるが、値は小さく、#297 の書き戻し・鍵の入れ替えの仕組みをそのまま使える。サーバーが `s1.` を解いて見えるのは `e1.` の文字列だけになる
- **検証の置き場所を分ける**
  - 端末（`src/modules/e2ee/domain/fieldRules.ts`。ゲストも同じ関数）。送信できなかった変更の一覧（`failedOperations.ts`）の名前は、解いて出す（解けなければ「（読めない値）」）。`E2EE_*` の理由の文言を足す: 名前は前後の空白を除いて空でない・文字数（今の `TEXT_LIMITS`）・制御文字（メモの改行とタブを除く）を含まない・見えない文字（`\p{Cf}`・空白）だけでない・`e1.` の値の形に合わない。今までサーバーの zod が見ていた文字数の上限は、端末のこの関数に移る
  - サーバー（`pushPatches.ts`・`src/shared/schemas/sync.ts` の完了の patch の `location`・`DataMergeService`・`e2ee.reencrypt`）: 値が `e1.` なら、形（`^e1\.p[1-9][0-9]*\.[A-Za-z0-9_-]+$`）・本体が 28 バイト以上・本体が「列の上限のバイト数 + 28」以下・版が利用者の今の世代と同じ、を確かめる。平文なら UTF-8 のバイト数が列の上限以下かを確かめる（移行の間と、グループの行）。列の上限のバイト数は、今の文字数の上限 × 3（UTF-16 の 1 単位は UTF-8 で 3 バイト以下、サロゲートペアの 2 単位は 4 バイトなので、今通る値はすべて通る）
  - サーバーは中身を読めないので、空の名前・見えない文字だけの名前の `e1.` は止められない。端末の検証を正とし、サーバーは大きさと形だけを守る（DB の容量と処理時間の守り）
- **グループの行には `e1.` を書けない**（#300 まで）。届いたら、その操作を `rejected`（`E2EE_NOT_ALLOWED_IN_GROUP`）にする。ほかのメンバーが読めない値が入るのを防ぐ
- **画面に出す前の扱い**（端末）: 解けない `e1.`（鍵の版がない・タグが合わない）は「（読めない値）」と出し、その値をリストへの追加・コピー・書き戻しに使わない（#297 の D3 と同じ理由。暗号文の文字列が名前として広がるのを防ぐ）
- **ほかの所で名前を読まないこと**: sync.merge のエラーのメッセージに名前を入れない（ID だけ）。保守用の API の `status` は件数だけ
- **値の長さ**: 暗号文の長さから、平文のおよその長さが分かる。詰め物はしない（リスク）

## D6: 鍵をなくしたときと、利用者への説明

`design-recovery.md` に分けた（鍵を開く道・包みの変更の守り・作り直し・文言の方針・URL のプレビュー）。

## D7: 段階

| 段階 | リリース | 中身 | DB |
|---|---|---|---|
| 1 | A | サーバーの expand: 表・`e2ee` ルーター・版 3 の同期・バイト数と `e1.` の検証・`status` の件数・`last_seen_at` の記録。端末は変えない | `e2ee_key_sets`・`e2ee_key_wraps`・`users.last_seen_at`（expand。マージの前に手動の migrate） |
| 2 | B | 端末: 鍵の準備・復旧キー・PRF の包み・メモリだけの解除・設定画面の「暗号化」・URL のプレビューの切り替え。データはまだ暗号化しない | なし |
| 3 | C | 端末: 版 3 の同期、送る値の暗号化と受けた値の復号、鍵の解除の画面、既存のデータの移行（design-migration.md） | なし |
| 4 | D | 端末: IndexedDB に `e1.` のまま入れる（design-local.md） | なし |
| 5 | E | contract: 版 2 以下の同期を断る、`VACUUM FULL`、文書（D の後。30 日の待ちは外した。design-migration.md） | なし |
| 6 | F | 移行しない利用者の個人のデータを期限で消す（知らせ・判定・削除。design-dormant.md）。E の後、期限の長さが決まってから | `dormant_purge_notices`（expand） |

段階 2 を分けるのは、データを暗号化する前に、鍵の準備と PRF の実機での動きを本番で確かめるため。段階 2 には、メモリだけで鍵を開く解除（PRF・復旧キー）も入れる（復旧キーの作り直し・パスキーの包みの追加に AK が要るため）。端末に鍵を置くのと 24 時間の期限は段階 3。段階 2 で鍵を作った利用者は、段階 3 が出るまで何も変わらない（サーバーは鍵のある利用者に版 3 を求めるので、段階 2 の端末は鍵の準備の後も版 2 で動ける必要がある → **段階 1 のサーバーは、版 3 を求めるのを、その利用者の `encryption_started_at` が入ってからにする**。design-migration.md）。

**戻し方**: リリース C の後は、Instant Rollback で段階 2 のコードに戻さない（`encryption_started_at` のある利用者の同期が `CLIENT_TOO_OLD` で止まり続ける）。問題が出たら、環境変数 `E2EE_START_ENCRYPTION=off` で、まだ暗号化を始めていない利用者（`encryption_started_at` が NULL）の `startEncryption` だけを断るようにし（新しく暗号化を始める人を止める。始めた人と移行済みの人は `e1.` のまま続ける）、段階 3 のコードを直して出す。`docs/operations/rollback.md` に書く。

## テストの方針

- domain の暗号の部品は、既知の値の試験（HKDF・AES-GCM・base32）と、取り違え（別の行・別の列・別の利用者の包み）が解けないことを、jsdom と Node の両方で流す
- サーバーの検証・API は `*.db.test.ts`。同期の版と移行は design-migration.md
- PRF は WebAuthn を偽物にした単体テストと、Playwright の仮想の認証器（CDP の `WebAuthn.addVirtualAuthenticator`。`hasPrf: true`）での E2E
- 解除・期限は design-local.md

## リスク

- **配るコードを信用する前提**: サーバー（Vercel）が乗っ取られて、鍵を盗む JavaScript を配られると守れない。E2EE が守るのは、DB・バックアップ・ログ・通信路と、配る仕組みに触れない形でのサーバーの乗っ取り
- 鍵をなくすとデータが戻らない（D6）。鍵の準備で復旧キーを控えたかを確かめる
- PRF の実装の差（D2）。実機での確かめで、返らない提供元が多ければ、復旧キーで開く人が増えるだけで、データは失わない
- 名前の長さが分かる（D3）
- 古い値に戻す攻撃（サーバーが前の暗号文を返す）は防がない
- 鍵の組の有無・移行済みかどうか（`getKeySet`・`migrated_at`）は、サーバーが偽れる。たとえば「鍵の組がない」と偽って、端末に新しい鍵を作らせたり、移行が済む前に平文の値を差し込んだりできる。移行が済むまでは、中身の正しさについてサーバーを信じることになる（中身を読まれないことは、端末が作った鍵で守られる）
- 2 重の暗号化（`s1.` と `e1.`）で値の大きさが約 1.8 倍になる。`recordBytes`（16KB）に収まることを、メモ 2000 文字の暗号文で確かめる

## ユーザーが決めた分かれ道（2026-12-21）

設計のレビューの後に、次のとおり決めた（proposal の「ユーザーが決めたこと」にも書いた）。

1. **復旧キーを控えたことの確かめ方**: 最後の 4 文字を打ってもらう（design-recovery.md の「鍵の準備」）
2. **すべての鍵をなくしたときの作り直し**: 個人のデータを消して作り直す機能を置く（design-recovery.md）
3. **鍵の準備**: 段階 3 から、ログイン中の全員に必須
4. **ログインしない利用者の平文**: 期限を決めて消す。最後に使ってから 180 日（2026-12-26 にユーザーが決めた）。仕組みは段階 6（design-dormant.md）。`users.last_seen_at` の記録は段階 1 から始める
5. **端末の暗号化で守れる範囲**: 守れるのは「期限が過ぎた後にアプリで開かれたとき」と「ログアウトした端末」だけだと設定画面で説明し、24 時間の形で作る（design-local.md）
