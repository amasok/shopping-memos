# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario（断りがなければ e2ee）。DB を通す確かめは `*.db.test.ts`（`npm run test:db`）。

承認された change を先に develop に取り込み、段階ごとに `feature/299-personal-e2ee-<段階>` のブランチと PR で実装する（feature-design.md の「承認の置き方」）。始める前に、#62 O11 と #298 段階 3 が develop に入っていることを確かめる。段階ごとのリリースの順は design.md の D7、本番の手順は design-migration.md。archive は段階 6 の PR で行う。

## 段階 1: サーバーの expand（リリース A）

- [x] 1.1 #298 が archive されていることを確かめ、`openspec/specs/sync/spec.md` の「同期のプロトコルの版」と、`openspec/specs/data-protection/spec.md` の「名前で比べる処理は暗号化しても同じ結果になる」を、この change の specs に MODIFIED で足す（版 3 と利用者ごとの `CLIENT_TOO_OLD`。個人の行の名前はサーバーで比べないこと）。`npm run spec:validate` を通す
- [x] 1.2 `src/modules/e2ee/domain/crypto/` に、HKDF・AES-256-GCM の値の暗号化と復号（`e1.`）・包みと解き（`w1.`）・AAD の作り方・AK からの `wrapKey` と `authKey` の導き方（AK は HKDF の入力にだけ使う）・復旧キーの生成と検査（Crockford の base32）を作る。既知の値の試験と取り違えの試験を jsdom と Node の両方で流す（「別の行の暗号文に付け替えられた値は解けない」「同じ値を 2 回暗号化すると違う暗号文になる」「ほかの利用者の包みに差し替えると解けない」「復旧キーは打ち間違いを見つける」）
- [x] 1.3 `src/shared/schemas/e2ee.ts` に `isE1Envelope`・列の上限のバイト数を作る。`pushPatches.ts` と `src/shared/schemas/sync.ts` の完了の patch の `location` の検証を、文字数からバイト数と `e1.` の形に替える（「上限の文字数の日本語の名前は平文でも通る」「上限のバイト数を超える平文は断る」「本体が大きすぎる e1 の値は断る」）
- [x] 1.4 `schema.ts` に `e2ee_key_sets`（`auth_key_hash` を含む）・`e2ee_key_wraps`（`deleted_at` を含む）を足し、`npm run db:generate` で migration を作る（expand）。`DrizzleKeySetRepository` を作り、状態を読むときは鍵の組の行を `FOR UPDATE` で取る
- [x] 1.5 `src/infrastructure/trpc/routers/e2ee.ts` に `getKeySet`・`setup`（1 つのトランザクション、復旧キーと `account` の包みが必須）・`addWrap`（insert だけ）・`replaceRecovery`・`deleteWrap`（論理削除）・`startEncryption`（`E2EE_START_ENCRYPTION=off` のときは、まだ始めていない利用者だけを断る）を作る。すべて `protectedProcedure` で本人の分だけ。包みの変更は `authKey` を定数時間で確かめ（`authKey` をログとエラーに出さない）、メールで知らせる（「鍵の準備でサーバーに届くのは包みだけ」「2 台で同時に鍵を準備するとサーバーの鍵は 1 組」のサーバーの分「復旧キーの包みのない鍵の組は作れない」「鍵の包みは本人の分だけ読める」「鍵を持たない人は復旧キーの包みを差し替えられない」「復旧キーを作り直すと古い包みは論理削除される」「同じパスキーの包みを上書きできない」「暗号化を止めるスイッチは始めていない利用者だけを止める」）
- [x] 1.6 `passkeyHooks.ts` のパスキーの削除で、同じ credentialId の包みも論理削除する（「パスキーを消すとその包みも消える」、auth「パスキーを削除すると暗号化の鍵の包みも論理削除される」）
- [x] 1.7 `SyncPushService`・`DataMergeService`・sync の router に、利用者の状態ごとの受け付けを入れる。`SUPPORTED_SYNC_PROTOCOL_VERSIONS = [2, 3]`、sync.merge に `protocolVersion`、pull と push の応答に `e2eeGeneration`（「グループの行の e1 の値は断る」「今の世代でない e1 の値は断る」「暗号化を始めた利用者の古いアプリは更新に進む」「鍵を準備しただけの利用者は版 2 でも同期できる」「移行済みの利用者の個人の行に平文は書けない」「移行済みでもグループの行には平文を書ける」、data-protection「端末で暗号化した値は s1 で包んで保存し e1 のまま返す」）
- [x] 1.8 `e2ee.pendingRows`・`reencrypt`・`completeMigration` を作る。`list_items` の個人の判定は親のリストで（「読んだ後に書き換えられた行は上書きしない」「暗号化し直しでは LWW の時刻を変えない」「ほかの利用者の行は暗号化し直せない」「暗号化し直しは個人の行で今の世代の値だけを書く」「平文が残っていると移行済みにならない」「移行済みになると古い操作の記録が消える」「移行済みの判定と同時に届いた平文は残らない」）
- [x] 1.9 `DrizzleGroupRepository.delete` で、`list_items.group_id` を NULL にし、関係する行の `updated_at` を進め、持ち主の `migrated_at` を戻す（「グループを消すとその行は個人の行として移行される」のサーバーの分）
- [x] 1.10 `e2ee.requestReset`・`cancelReset`（`authKey`）・`executeReset` を作る。申し込みは 1 人に 1 つで 7 日後から 7 日の間だけ実行でき、取り消しから 30 日は申し込めず、実行は取り消されていないことを確かめ直してから、個人の行と `sync_operations` の削除・包みの論理削除・世代の更新を 1 つのトランザクションで行う。申し込み・取り消し・実行のメール（「実行できる期間を過ぎた申し込みは無効になる」「取り消しから 30 日は申し込めない」「作り直しを申し込んでもすぐには消えない」「7 日たつ前には作り直しを実行できない」「申し込みの間に鍵を開けば取り消せる」「authKey がなければ申し込みを取り消せない」「申し込みの間の申し込みは期限を延ばさない」「作り直すと個人のデータだけが消える」「10 分を過ぎたセッションでは作り直せない」）
- [x] 1.11 保守用の API の `status` に、E2EE の件数と人数を足す（「status は E2EE の件数と人数だけを返す」）。`/api/ogp` が URL をログに出さないことのテストを足す（「/api/ogp は URL をログに出さない」）
- [x] 1.12 `users.last_seen_at` を足し（同じ migration。既存の行は当てた時刻）、ログインと sync.pull（1 日に 1 回まで）で進める（「ログインすると最後に使った日時が進む」「sync.pull は 1 日に 1 回だけ書く」）
- [x] 1.14 段階 1 の前半のレビューの残り: `setup` で新しい鍵の組ができたときのメール（「新しい鍵の組ができると本人に知らせる」）、論理削除から 30 日たった包みの掃除（ログインのときに 1 日 1 回まで。「論理削除から 30 日たった包みだけを消す」）、回数の上限の表（rate-limit「作り直しの申し込みは 1 時間に 20 回を超えると断り、取り消しは断らない」「違う authKey の包みの変更は回数に数えない」）
- [x] 1.13 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 2: 鍵の準備・PRF・メモリだけの解除（リリース B。A が本番に出てから）

- [x] 2.1 `src/modules/e2ee/infrastructure/webauthnPrf.ts` を作り、`LoginForm` のパスキーのログインと `PasskeyPrompt`・`PasskeySection` の登録に PRF の `eval` と `returnWebAuthnResponse` を足す。PRF の値は 32 バイトのときだけ使う（「PRF の値はサーバーに送らない」）
- [x] 2.2 メモリだけで鍵を開く解除（パスキーの PRF・復旧キー）と、包みの作り直し（PRF が返ったのに解けないとき）を作る。端末の DB には置かない（「PRF が返るパスキーでログインすると鍵が開く」「メールのコードでログインした後にパスキーで開ける」「PRF が返らないパスキーでは復旧キーを求める」「登録で PRF が返らなくても認証で返れば包みを作る」「PRF が返っても包みが解けなければ復旧キーへ進む」）
- [x] 2.3 鍵の準備の画面（説明・`getKeySet` の確かめ・復旧キー・控えの確かめ・PRF の包み・`setup`・負けたときの文言）を作り、ログインの後に鍵がなければ出す。まだデータは暗号化しない（「鍵の準備の画面に、なくすと戻せないことが出る」「復旧キーの最後の 4 文字を打たないと鍵の準備を終えられない」、「2 台で同時に鍵を準備するとサーバーの鍵は 1 組」の端末の分）
- [x] 2.4 設定画面に「暗号化」の欄（状態・パスキーごとの「鍵を開ける／開けない」・復旧キーの作り直し・作り直し）と「URL のプレビューを表示する」を足す。`OGPPreview` は切っていれば呼ばない（「復旧キーを作り直すと古い復旧キーでは開けない」「プレビューを切ると /api/ogp を呼ばない」）
- [x] 2.5 プライバシーの説明（`src/app/privacy/`）に、守るもの・守らないもの・URL のプレビュー・なくしたときを書く（design-recovery.md の文言の方針）
- [x] 2.6 Playwright の仮想の認証器（PRF あり・なし）で、鍵の準備の E2E を書く（PRF ありはパスキーの包みができ、なしは復旧キーの包みだけ）
- [x] 2.7 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run build`・`npm run test:e2e:local`

## 段階 3: データの暗号化と移行（リリース C。B が本番に出てから）

- [x] 3.1 ユーザーの DB の版 11 に `keyStore` を足し、`prf`／`persistent` の決め方・24 時間の期限・ログアウトでの削除（DB を消す前に空にする）を作る（design-local.md。「最後に使ってから 24 時間を過ぎると解除を求める」「24 時間以内に使えば期限が延びる」「端末に置いた鍵は取り出せない」「PRF のない端末は期限なしで開いたまま」「ログアウトすると鍵も消える」「ログアウトでユーザーの DB を消せなくても鍵は消える」「設定画面に端末の暗号化で守れる範囲が出る」）
- [x] 3.2 `src/modules/e2ee/domain/fieldRules.ts` を作り、商品・タグ・リスト・リストの商品の作成と変更の入力で使う（ゲストも）（「見えない文字だけの名前は作れない」「101 文字の名前は端末で断る」）
- [x] 3.3 鍵が開いたら `startEncryption` を呼び、push の前にキューの個人の平文を `e1.` に書き換える（`pendingMerge` は平文のまま置き、送る直前に暗号化する）。積むときに個人の行の値を暗号化し、pull と `catalog.getTags` で受けた `e1.` を解いて端末の DB に入れる。解けない値と、移行済みの後の個人の平文は「（読めない値）」にし、写さない。鍵が閉じている間は同期を止める。`SYNC_PROTOCOL_VERSION = 3`（「個人の商品の名前とメモは e1 の形で送られる」「グループの商品の名前は平文で送られる」「解けない値はリストに写さない」「鍵が閉じている間は同期を止める」「前に積んだ平文の操作はほかの端末の移行の後も e1 で届く」「移行済みと知っている端末は個人の行の平文を受け入れない」「作り直した後のほかの端末は古い鍵で書けない」「鍵のない利用者は鍵の準備を終えるまでログイン中のデータを使えない」）
- [x] 3.4 `failedOperations.ts` の名前を解いて出し、`E2EE_*` の理由の文言を足す（sync「暗号化した名前の送信できなかった変更は解いて出す」「E2EE の理由は利用者の言葉で出す」）
- [x] 3.5 ゲストのデータの取り込みを、鍵の組があれば鍵が開くまで待たせ、送る前に暗号化する（「鍵が開くまでゲストのデータの取り込みを待つ」「鍵のない利用者は平文で取り込む」）
- [x] 3.6 移行の流れ（`pendingRows`・送る前に解いて確かめる・`reencrypt` の繰り返し → `completeMigration`。鍵を開くたびに状態を見て、暗号化中なら流す）を作る（「平文の商品が暗号化し直される」「論理削除された行も暗号化し直される」「途中で閉じても続きから移行する」「グループを消すとその行は個人の行として移行される」の端末の分）
- [x] 3.7 作り直しの端末の流れ（申し込みの時に手元のデータを端末だけの鍵で写す → 7 日後に実行 → 鍵の準備 → 新しい鍵で書き戻す → 写しを消す）、写しがある間のログアウトの確認と DB を消さない扱い、鍵を開いたときの申し込みの全画面の知らせと取り消し（「鍵を開いた端末に申し込みが出る」「作り直しの待ちの写しがある端末はログアウトの前に確かめる」「違うユーザーでログインしても写しのある DB は消さない」）と、ほかの端末が `e2eeGeneration` の違いで気づく流れを作る（「鍵の開いた端末で作り直すと手元のデータを新しい鍵で書き戻す」「ほかの端末は世代の違いで作り直しに気づく」）
- [x] 3.11 完了（finishShopping）のサーバーの処理で、リストの商品の名前を読まない形にする（`readListEntries` の `name` と `planFinishShopping` の `purchaseNames`。使うのは「商品があるか」だけなので、`e1.` でも結果は変わらないが、個人の行の値をサーバーで比べない決まりに合わせる）
- [x] 3.8 `docs/operations/rollback.md` に、リリース C の後は段階 2 に戻さないことと `E2EE_START_ENCRYPTION=off` を書く
- [x] 3.9 E2E: 平文のデータのある利用者で、鍵の準備から移行の後まで、画面の名前が変わらず DB の値が `e1.` になること
- [x] 3.10 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`（手元の E2E は `e2e/auth/encryption.spec.ts` だけ。`test:run` と E2E の全体は PR の CI で流す）

## 段階 4: 端末の DB の暗号化（リリース D。C が本番に出てから）

- [x] 4.1 端末の repository を、個人の行の値を書く前に暗号化し、読んだ後に解く形にする。名前での突き合わせ・並べ替えは解いた後の値でする。pull の `e1.` は解かずに入れ、鍵が閉じていても同期を続ける（「端末の DB の個人の商品の名前は e1 の形」「鍵が閉じていても pull の値は入る」「ゲストのデータは平文のまま」）
- [x] 4.2 端末の中の移行（ユーザーの DB とキューの平文を `e1.` に書き換える）を作る。Dexie の版 12 で `items`・`tags` の `name` の索引を外す
- [x] 4.3 1000 件の商品で一覧の復号の時間を測り、100ms を超えるならメモリに解いた値を持つ（design-local.md のリスク。測った結果もそこに書いた）
- [x] 4.4 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run build`・`npm run test:e2e:local`

## 段階 5: contract（リリース E。D が本番に出た後。30 日の待ちは 2026-12-26 に外した。design-migration.md）

- [x] 5.1 `SUPPORTED_SYNC_PROTOCOL_VERSIONS = [3, 4]`（4 は #300）にし、版 2 のテストを `CLIENT_TOO_OLD` のテストに替える。段階 3 の同期の境界の暗号化のうち、段階 4 で使わなくなった道を消す（端末の側に、使われなくなった道は残っていなかった。消したのは、サーバーの利用者ごとの版 2 の判定）
- [x] 5.2 `docs/design-doc.md`・`docs/operations/` に、鍵の仕組み・`status` の見方・`VACUUM FULL` の手順・Neon の develop ブランチの作り直しを書く
- [x] 5.3 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 6: 移行しない利用者の個人のデータを期限で消す（リリース F。E の後）

- [x] 6.1 期限の長さ（`DORMANT_PERSONAL_DATA_DAYS`）と `DORMANT_PURGE_START` の値、知らせのメールと画面の文言、利用規約とプライバシーの説明の更新を、ユーザーに確かめてもらう（design-dormant.md。2026-12-26 に、180 日・メールの文・古い版の同期も使った日に数えることが決まった。`DORMANT_PURGE_START` は本番に出した日）
- [x] 6.2 `src/modules/e2ee/application/dormantPurge.ts` に対象の判定を作る（「個人のデータがグループだけの利用者は対象にならない」「期限の日数が決まっていなければ何もしない」「期限はリリースの日より前から数えない」「使い続けているセッションがあれば対象にならない」、「移行済みの利用者は消さない」の判定の分）。断る版の sync.pull・sync.push でも `last_seen_at` を進める（「断られる古い版の同期でも最後に使った日時が進む」）。セッションが延びたときも進め、外部のエージェントの利用も見る（「同期しない人も、セッションが延びると最後に使った日時が進む」「外部のエージェントだけで使っている利用者は消さない」）
- [x] 6.3 `dormant_purge_notices` を足し（expand）、保守用の API に `dormant-notify` を作る。ログインで知らせの記録を消す（「30 日前に入った利用者に 1 回だけ知らせる」「知らせの記録とログにメールアドレスを残さない」「ログインすると知らせの記録が消える」「前の知らせの後に使った利用者には知らせ直す」「知らせの後に増えた平文の行は知らせ直してから消す」）
- [x] 6.4 保守用の API に `dormant-purge` を作り、`status` に対象の人数などを足す（「期限を過ぎた移行していない利用者の個人のデータが消える」「移行済みの利用者は消さない」「知らせを 2 回送っていない利用者は消さない」「直前にログインした利用者は消さない」「グループが消えて平文の行ができた移行済みの人の e1 の行は残る」「知らせが遅れても知らせてから 30 日は消さない」「暗号化した値が混ざった行と、それを含むリストは残る」「status に期限で消す対象の人数が出る」）。個人のタグがグループの商品に付けられるかを最初に確かめる（付けられない）
- [x] 6.5 ログインした利用者に 1 回だけ、期限で消える決まりを知らせる画面と、プライバシーの説明・利用規約の文（`last_seen_at` の記録を含む）を足す（「ログインした利用者に期限を 1 回だけ知らせる」「プライバシーの説明と利用規約に期限が出る」）
- [x] 6.6 手元で `npm run lint`・`npm run typecheck`・`npm run spec:validate`・関係する単体テスト・`scripts/encryption-maintenance_test.sh`
- [x] 6.7 PR の CI で `npm run test:run`・`npm run test:db`（`dormant-purge.db.test.ts`・`user-activity.db.test.ts`・`login-history.db.test.ts`・`session.db.test.ts` を含む）・`npm run build`・E2E が通る
- [x] 6.8 #306 に、知らせのメールが `users.email` の復号に頼ることを書く。長くオフラインだった端末に平文の写しが残ることを、後の課題として Issue にする
- [x] 6.9 リリース F の作業（migration を先に当てる・環境変数を置く・`status` を見る。`docs/operations/encryption-keys.md` の 13）
