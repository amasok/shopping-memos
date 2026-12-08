# Tasks

承認待ち。各タスクは RED → GREEN → REFACTOR の順に進める。かっこ内は、そのタスクでテストを書く specs の Scenario。実 DB が要るテストは `*.db.test.ts`（`npm run test:db`）、E2E は `e2e/auth/passkey.spec.ts`（chromium-auth、CDP の仮想の認証器。design の D9）。

段階ごとに PR を出す。**A5a**（1〜4）→ **A5b**（5〜7）。A5b が develop に入るまで develop から main へは出さない（design の D9）。

## A5a: サーバー・設定画面・通知

### 1. パッケージと環境変数

- [ ] 1.1 `@better-auth/passkey@1.7.25` を版を固定して入れる（`better-auth` と同じ版。peer のぶつかりは `overrides` で合わせ、`--legacy-peer-deps` は使わない）。Dependabot で `better-auth`・`@better-auth/*` を同じグループで上げるようにする（グループがなければ足す）
- [ ] 1.2 `env.ts` のテストを先に書き、`NEXT_PUBLIC_PASSKEY_ENABLED`・`PASSKEY_RP_ID` の確認を足す（「Preview でパスキーを有効にすると起動で止まる」「RP ID がアプリのホストと合わないと起動で止まる」「RP ID がアプリのホストと同じなら起動できる」「ローカルでは RP ID を省くとアプリのホストを使う」。`NEXT_PUBLIC_PASSKEY_ENABLED` に `true`・`false` 以外の値を入れるとエラーになることも確かめる）
- [ ] 1.3 `src/lib/featureFlags.ts` に `isPasskeyEnabled` を足す。テストを先に書く
- [ ] 1.4 `.env.example`・`docs/INFRASTRUCTURE.md`（環境変数の表と Preview の確認）・CI の E2E の `env`（ビルドと起動）・`scripts/e2e-local.sh` に足す

### 2. 規則の純粋関数

- [ ] 2.1 `passkeyNameSchema`（`src/shared/schemas/passkey.ts`）のテストを先に書き、実装する（「使えない文字や長すぎる名前のパスキーは登録できない」の検証の部分。絵文字をコードポイントで数える、空なら「パスキー」）
- [ ] 2.2 `isSessionFresh`・`passkeyNameFromUserAgent`（`src/lib/auth/`）のテストを先に書き、実装する（「追加の名前は端末の種類から付く」の推定の部分。10 分ちょうどの境界も確かめる）
- [ ] 2.3 `webauthnSupport.ts`（`supportsWebAuthn`・`supportsConditionalUI`・`hasPlatformAuthenticator`）のテストを先に書き、実装する

### 3. サーバー

- [ ] 3.1 route の許可リストを `allowedAuthPaths(passkeyEnabled)` にする。テストを先に書く（「無効なときはパスキーの API が 404 になる」「パスキーの名前の変更の API は 404 になる」「パスキーの API は別のオリジンからは 403 になる」、今の「許可していないパスは 404 になる」「許可したパスは動く」も通ること）
- [ ] 3.2 `createAuth` に passkey プラグイン（design の D1 の設定）・`session.freshAge: 600`・drizzleAdapter の `passkeys`・`disabledPaths` の `/passkey/update-passkey` を足す。実 DB のテストを先に書く（「10 分以内にログインしたセッションならパスキーを登録できる」「ログインから 10 分を過ぎたセッションではパスキーを登録できない」「ログインしていないとパスキーを登録できない」「登録のオプションは利用者の確認と端末への保存を求める」「利用者の確認のない応答ではパスキーを登録できない」。登録の応答は `@simplewebauthn/server` のテスト用の鍵で組み立てる）
- [ ] 3.3 hooks の before（名前の検証・`createSession` を捨てる・削除の fresh と名前の控え）のテストを先に書き、実装する（「使えない文字や長すぎる名前のパスキーは登録できない」「登録の API でセッションは作られない」「ログインから 10 分を過ぎたセッションではパスキーを削除できない」「10 分以内にログインしたセッションならパスキーを削除できる」「ほかのユーザーのパスキーは削除できない」「ほかのユーザーのパスキーは一覧に出ない」）
- [ ] 3.4 hooks の after（追加・削除の通知、パスキーのログインでのロックの解除）と rateLimit の customRules のテストを先に書き、実装する（「パスキーを登録すると本人に通知が届く」「パスキーを削除すると本人に通知が届く」「登録に失敗したら通知は送らない」「通知の送信に失敗してもパスキーは登録される」「パスキーでログインするとコードのロックが解ける」「同じ IP から 1 分に 11 回目のパスキーのログインは断る」「利用者の確認のない応答ではログインできない」のサーバーの部分）

### 4. 設定画面

- [ ] 4.1 `client.ts` に `passkeyClient()`、`AuthContext` に `sessionCreatedAt` を足す。テストを先に書く
- [ ] 4.2 `PasskeySection` のテストを先に書き、実装する（「設定画面に自分のパスキーの一覧が出る」「パスキーがなければ空の案内が出る」「パスキーに対応していない端末では追加のボタンが出ない」「ログインから 10 分を過ぎているとログインし直すよう案内する」「削除の前に確認する」「無効なときは画面にパスキーの UI が出ない」の設定画面の部分）
- [ ] 4.3 E2E を書く（登録 → 一覧 → 通知のメール（テスト用の受け箱）→ 削除。「ログインし直すと設定画面に戻ってパスキーを追加できる」「パスキーを全部消してもメールのコードでログインできる」、UV なしの認証器で登録が断られること）
- [ ] 4.4 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local` が通る

## A5b: ログイン画面・登録を勧めるボトムシート

### 5. ログイン画面

- [ ] 5.1 `otpMessages.ts` にパスキーの文言を足し、`LoginForm` のテストを先に書いて、ボタンと Conditional UI を実装する（「メールアドレスの入力欄でパスキーの候補を出す」「パスキーを取り消すとメールでログインできると案内する」「オフラインではパスキーでログインできない」「WebAuthn に対応していないブラウザではボタンを出さない」「無効なときは画面にパスキーの UI が出ない」のログイン画面の部分）

### 6. 登録を勧めるボトムシート

- [ ] 6.1 `PasskeyPrompt` のテストを先に書き、実装して `providers.tsx` に置く（「パスキーのないユーザーがログインすると登録を勧める」「表示名の設定の後に登録を勧める」「ボトムシートからパスキーを登録できる」「あとでを押すと次からは勧めない」「ほかのユーザーのあとでは引き継がない」「パスキーのあるユーザーには勧めない」「ログインから 10 分を過ぎたセッションでは勧めない」「プラットフォームの認証器のない端末では勧めない」）

### 7. E2E と確認

- [ ] 7.1 E2E を書く（「パスキーでログインできる」「パスキーでログインするとログインの前にいた画面に戻る」「パスキーでログインするとゲストのデータが取り込まれる」「削除したパスキーではログインできない」「利用者の確認のない応答ではログインできない」、ボトムシートからの登録と「あとで」）
- [ ] 7.2 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local` が通る
