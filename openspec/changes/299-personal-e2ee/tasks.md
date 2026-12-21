# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario（すべて e2ee）。DB を通す確かめは `*.db.test.ts`（`npm run test:db`）。

承認された change を先に develop に取り込み、段階ごとに `feature/299-personal-e2ee-<段階>` のブランチと PR で実装する（feature-design.md の「承認の置き方」）。始める前に、#62 O11 と #298 段階 3 が develop に入っていることを確かめる。段階ごとのリリースの順は design.md の D7、本番の手順は design-migration.md。archive は段階 5 の PR で行う。

## 段階 1: サーバーの expand（リリース A）

- [ ] 1.1 #298 が archive されていれば、`openspec/specs/sync/spec.md` の「同期のプロトコルの版」を、この change の `specs/sync/spec.md` に MODIFIED で足し、版 3 と利用者ごとの `CLIENT_TOO_OLD` を書く（design-migration.md の「同期の版 3」）。`npm run spec:validate` を通す
- [ ] 1.2 `src/modules/e2ee/domain/crypto/` に、HKDF・AES-256-GCM の値の暗号化と復号（`e1.`）・包みと解き（`w1.`）・AAD の作り方・復旧キーの生成と検査（Crockford の base32）を作る。既知の値の試験と取り違えの試験を jsdom と Node の両方で流す（「別の行の暗号文に付け替えられた値は解けない」「同じ値を 2 回暗号化すると違う暗号文になる」「ほかの利用者の包みに差し替えると解けない」「復旧キーは打ち間違いを見つける」）
- [ ] 1.3 `src/shared/schemas/e2ee.ts` に `isE1Envelope`・列の上限のバイト数を作る。`pushPatches.ts` の名前・メモ・購入場所の検証を、文字数からバイト数と `e1.` の形に替える（「上限の文字数の日本語の名前は平文でも通る」「上限のバイト数を超える平文は断る」「本体が大きすぎる e1 の値は断る」）
- [ ] 1.4 `schema.ts` に `e2ee_key_sets`・`e2ee_key_wraps` を足し、`npm run db:generate` で migration を作る（expand）。`DrizzleKeySetRepository` を作る
- [ ] 1.5 `src/infrastructure/trpc/routers/e2ee.ts` に `getKeySet`・`setup`（なければ入れる）・`putWrap`・`deleteWrap`・`replaceRecovery`・`startEncryption` を作る。すべて `protectedProcedure` で本人の分だけ（「鍵の準備でサーバーに届くのは包みだけ」「2 台で同時に鍵を準備するとサーバーの鍵は 1 組」「鍵の包みは本人の分だけ読める」）
- [ ] 1.6 `passkeyHooks.ts` のパスキーの削除で、同じ credentialId の包みも消す（「パスキーを消すとその包みも消える」）
- [ ] 1.7 `SyncPushService`・`DataMergeService`・sync の router に、利用者の状態ごとの受け付けを入れる。`SUPPORTED_SYNC_PROTOCOL_VERSIONS = [2, 3]`、sync.merge に `protocolVersion`（「グループの行の e1 の値は断る」「今の世代でない e1 の値は断る」「暗号化を始めた利用者の古いアプリは更新に進む」「鍵を準備しただけの利用者は版 2 でも同期できる」「移行済みの利用者の個人の行に平文は書けない」「移行済みでもグループの行には平文を書ける」）
- [ ] 1.8 `e2ee.pendingRows`・`reencrypt`・`completeMigration` を作る（「読んだ後に書き換えられた行は上書きしない」「暗号化し直しでは LWW の時刻を変えない」「ほかの利用者の行は暗号化し直せない」「平文が残っていると移行済みにならない」「移行済みになると古い操作の記録が消える」）
- [ ] 1.9 `e2ee.resetPersonalData`（確認の文字・個人の行と包みと `sync_operations` の削除・世代の更新）を作る（「作り直すと個人のデータだけが消える」のサーバーの分）
- [ ] 1.10 保守用の API の `status` に、個人の行の `e1.`・平文の件数と、状態ごとの人数を足す（design-migration.md）。`/api/ogp` が URL をログに出さないことのテストを足す（「/api/ogp は URL をログに出さない」）
- [ ] 1.11 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 2: 鍵の準備と PRF（リリース B。A が本番に出てから）

- [ ] 2.1 `src/modules/e2ee/infrastructure/webauthnPrf.ts` を作り、`LoginForm` のパスキーのログインと `PasskeyPrompt`・`PasskeySection` の登録に PRF の `eval` と `returnWebAuthnResponse` を足す。PRF の値は 32 バイトのときだけ使う（「PRF の値はサーバーに送らない」）
- [ ] 2.2 鍵の準備の画面（説明・復旧キー・控えの確かめ・PRF の包み・`setup`）を作り、ログインの後に鍵がなければ出す。まだデータは暗号化しない（「鍵の準備の画面に、なくすと戻せないことが出る」、「2 台で同時に鍵を準備するとサーバーの鍵は 1 組」の端末の分）
- [ ] 2.3 設定画面に「暗号化」の欄（状態・パスキーごとの「鍵を開ける／開けない」・復旧キーの作り直し・作り直し）と「URL のプレビューを表示する」を足す。`OGPPreview` は切っていれば呼ばない（「復旧キーを作り直すと古い復旧キーでは開けない」「プレビューを切ると /api/ogp を呼ばない」）
- [ ] 2.4 プライバシーの説明（`src/app/privacy/`）に、守るもの・守らないもの・URL のプレビュー・なくしたときを書く（design.md の D6 の文言の方針）
- [ ] 2.5 Playwright の仮想の認証器（PRF あり・なし）で、鍵の準備の E2E を書く（PRF ありはパスキーの包みができ、なしは復旧キーの包みだけ）
- [ ] 2.6 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run build`・`npm run test:e2e:local`

## 段階 3: データの暗号化と移行（リリース C。B が本番に出てから）

- [ ] 3.1 ユーザーの DB の版 11 に `keyStore` を足し、解除（PRF・復旧キー）・`prf`／`persistent` の決め方・24 時間の期限・ログアウトでの削除を作る（design-local.md。「PRF が返るパスキーでログインすると鍵が開く」「メールのコードでログインした後にパスキーで開ける」「PRF が返らないパスキーでは復旧キーを求める」「登録で PRF が返らなくても認証で返れば包みを作る」「最後に使ってから 24 時間を過ぎると解除を求める」「24 時間以内に使えば期限が延びる」「端末に置いた鍵は取り出せない」「PRF のない端末は期限なしで開いたまま」「ログアウトすると鍵も消える」）
- [ ] 3.2 `src/modules/e2ee/domain/fieldRules.ts` を作り、商品・タグ・リスト・リストの商品の作成と変更の入力で使う（ゲストも）（「見えない文字だけの名前は作れない」「101 文字の名前は端末で断る」）
- [ ] 3.3 キューに積むときに個人の行の値を暗号化し、pull と `catalog.getTags` で受けた `e1.` を解いて端末の DB に入れる。解けない値は「（読めない値）」にし、写さない。鍵が閉じている間は同期を止める。`SYNC_PROTOCOL_VERSION = 3`。sync.merge の送る前の暗号化（「個人の商品の名前とメモは e1 の形で送られる」「グループの商品の名前は平文で送られる」「解けない値はリストに写さない」「鍵が閉じている間は同期を止める」「作り直した後のほかの端末は古い鍵で書けない」）
- [ ] 3.4 移行の流れ（キューを送り切る → `startEncryption` → `pendingRows`・`reencrypt` の繰り返し → `completeMigration`）を作る（「平文の商品が暗号化し直される」「論理削除された行も暗号化し直される」「途中で閉じても続きから移行する」）
- [ ] 3.5 E2E: 平文のデータのある利用者で、鍵の準備から移行の後まで、画面の名前が変わらず DB の値が `e1.` になること
- [ ] 3.6 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 4: 端末の DB の暗号化（リリース D。C が本番に出てから）

- [ ] 4.1 端末の repository を、個人の行の値を書く前に暗号化し、読んだ後に解く形にする。名前での突き合わせ・並べ替えは解いた後の値でする。pull の `e1.` は解かずに入れ、鍵が閉じていても同期を続ける（「端末の DB の個人の商品の名前は e1 の形」「鍵が閉じていても pull の値は入る」「ゲストのデータは平文のまま」）
- [ ] 4.2 端末の中の移行（ユーザーの DB とキューの平文を `e1.` に書き換える）を作る。Dexie の版 12 で `items`・`tags` の `name` の索引を外す
- [ ] 4.3 1000 件の商品で一覧の復号の時間を測り、100ms を超えるならメモリに解いた値を持つ（design-local.md のリスク）
- [ ] 4.4 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run build`・`npm run test:e2e:local`

## 段階 5: contract（リリース E。C が本番に出てから 30 日後）

- [ ] 5.1 `SUPPORTED_SYNC_PROTOCOL_VERSIONS = [3]` にし、版 2 のテストを `CLIENT_TOO_OLD` のテストに替える。段階 3 の同期の境界の暗号化のうち、段階 4 で使わなくなった道を消す
- [ ] 5.2 `docs/design-doc.md`・`docs/operations/` に、鍵の仕組み・`status` の見方・`VACUUM FULL` の手順・Neon の develop ブランチの作り直しを書く
- [ ] 5.3 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local`
