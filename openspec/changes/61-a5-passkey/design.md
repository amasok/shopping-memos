# Design: パスキーの登録・ログイン・管理

## Context

A3a・A3b で Better Auth（`better-auth@1.7.25`）に切り替え、メールのコードのログインが本番（`https://list.kounoco.net`）で動いている。A4 で表示名と設定画面のアカウント欄（`AccountActions`）を足した。関係する今のつくり:

- `src/infrastructure/auth/server.ts` の `createAuth`: emailOTP・rateLimit（`storage: "database"`）・`disabledPaths`・`hooks.before`/`after`（OTP の乱用対策と、ログイン成功での `otpEvents.recordUnlocked`）・`nextCookies()`。セッションは DB だけ（cookieCache なし）
- `route.ts` の `ALLOWED_AUTH_PATHS`（許可リスト）と、POST のオリジンの確認（`isSameOriginRequest`）
- `env.ts` の `resolveAuthEnv`（Zod。本番・Vercel・`NODE_ENV=production` で必須の確認、エラーには名前だけ）。`startup.ts` が起動時に呼ぶ
- メールの通知: `EmailSender.sendNotice` に `passkey-added`・`passkey-removed` の文面が A1 で作ってある（`email/templates/notice.ts`。名前の改行・制御文字を除き 64 文字で切る）
- `passkeys` テーブル（A2 の expand）と `passkeys_user_idx`
- `Permissions-Policy` は `publickey-credentials-get=(self)`・`publickey-credentials-create=(self)` を許可済み（#71）

## Goals / Non-Goals

**Goals:** proposal の What Changes。**Non-Goals:** proposal の Non-goals。

## Decisions

### D1. パッケージとプラグインの設定

- `@better-auth/passkey@1.7.25` を版を固定して足す（node_modules と npm のメタデータで確かめた: peer は `better-auth ^1.7.25`・`@better-auth/core ^1.7.25`・`better-call ~1.4.5`・`@better-fetch/fetch 1.3.3`・`nanostores ^1.0.1`、依存は `@simplewebauthn/server ^13.3.2`・`@simplewebauthn/browser ^13.3.0`・`zod ^4.5.4`）。サーバーは `import { passkey } from "@better-auth/passkey"`、クライアントは `import { passkeyClient } from "@better-auth/passkey/client"`。peer のぶつかりが出たら `overrides` で合わせ、`--legacy-peer-deps` は使わない
- 設定（パスキーが有効なときだけ `plugins` に入れる。`nextCookies()` の前）:

  ```ts
  passkey({
    rpID: env.passkey.rpID,
    rpName: "買い物メモ",
    origin: env.baseURL,               // 1 つだけ。trustedOrigins の Preview のホストは入れない
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    schema: { passkey: { modelName: "passkeys" } },
    registration: { requireSession: true },  // 既定どおり。パスキーだけでの登録はしない
  })
  ```

- プラグインの既定（1.7.25 で確かめた）: `generate-register-options`（GET）・`verify-registration`（POST）は `sensitiveSessionMiddleware` と `freshSessionMiddleware`。`verify-authentication` は `userVerification === "required"` なら `requireUserVerification: true` で確かめる。`delete-passkey`・`update-passkey` は `sessionMiddleware` と `requireResourceOwnership`（本人の行だけ）で、**fresh は求めない**（D4 で足す）。`list-user-passkeys` は本人の行だけを返す
- `freshSessionMiddleware` は `session.createdAt` からの経過で判定する（`updatedAt` ではない。使っている間の 1 日ごとの延長では fresh に戻らない）。`session.freshAge: 600`（10 分）を設定する。fresh を使うほかの API（`/list-sessions`・`/list-accounts`・`/delete-user`・`/update-user`）は許可リストの外か `disabledPaths` なので、影響はない。`/revoke-sessions` は `sensitiveSessionMiddleware` だけなので、A4 の振る舞いは変わらない

### D2. DB（マイグレーションなし）

- `passkeys` の列（`id`・`name`・`public_key`・`user_id`（FK cascade）・`credential_id`（unique）・`counter`・`device_type`・`backed_up`・`transports`・`aaguid`・`created_at`）は、プラグインの schema（`name`・`publicKey`・`userId`・`credentialID`・`counter`・`deviceType`・`backedUp`・`transports`・`createdAt`・`aaguid`）と一致する。`userId` の索引もある。足りない列はない
- drizzleAdapter の `schema` に `passkeys: schema.passkeys` を足し、プラグインの `schema.passkey.modelName` を `"passkeys"` にする
- 「最終使用」の列はない（proposal の未確定事項 3）。足すと決まったら、`last_used_at timestamp NULL` を expand で別の PR・別のリリースに先に出し、`authentication.afterVerification` で更新する
- リリース手順への影響: なし（マイグレーションがないので、#164 の手動の migrate は要らない）

### D3. 環境変数と起動時の確認（`env.ts`）

| 環境 | `NEXT_PUBLIC_PASSKEY_ENABLED` | `PASSKEY_RP_ID` | `BETTER_AUTH_URL` |
|------|------------------------------|-----------------|-------------------|
| 本番（`VERCEL_ENV=production`） | `true`（A5b を出すリリースから） | `list.kounoco.net` | `https://list.kounoco.net` |
| Preview（`VERCEL_ENV=preview`） | 入れない（`true` なら起動で止める） | 入れない（入っていても使わない） | develop の固定 URL |
| ローカルの開発 | `true`（`.env.example`） | 省略可（`BETTER_AUTH_URL` のホスト = `localhost`） | `http://localhost:3000` |
| E2E（CI・`scripts/e2e-local.sh`。`next start` で `NODE_ENV=production`） | `true`（ビルドと起動の両方） | `localhost` | `http://localhost:<port>`（webServer ごと） |

- `AuthEnv` に `passkey: { rpID: string } | null` を足す。`NEXT_PUBLIC_PASSKEY_ENABLED` は `"true"` で有効、未設定・空・`"false"` で無効、それ以外の値はエラー
- 有効なときの確認（どれもエラーのメッセージは名前だけ）:
  - `isDeployed`（本番・Vercel・`NODE_ENV=production`）で `PASSKEY_RP_ID` が欠けたらエラー。開発では `BETTER_AUTH_URL`（なければ `DEV_AUTH_URL`）のホスト名を使う
  - `PASSKEY_RP_ID` はホスト名だけ（小文字の英数字・`-`・`.`。scheme・ポート・パス・空白・末尾の `.` を含まない）
  - `PASSKEY_RP_ID` は `BETTER_AUTH_URL` のホスト名と**完全に一致**すること（親のドメイン `kounoco.net` も認めない。ほかのサブドメインとパスキーを共有しないため）
  - `VERCEL_ENV=preview` で有効ならエラー（ホストがデプロイごとに変わり、登録したパスキーが使えなくなるため。決定事項 4）
- クライアントは `src/lib/featureFlags.ts` に `isPasskeyEnabled(value = process.env.NEXT_PUBLIC_PASSKEY_ENABLED)` を足す（`isLocalFirstEnabled` と同じ流儀。ビルド時に埋め込まれる）。サーバーは実行時の `process.env` を読む。Vercel ではどちらも同じ変数なので食い違わない。E2E はビルドと起動の両方に渡す
- `.env.example`・`docs/INFRASTRUCTURE.md` の表・CI の E2E の `env`・`scripts/e2e-local.sh` に足す

### D4. サーバーの hooks（`server.ts`）

- **許可リスト**（`route.ts`）: `ALLOWED_AUTH_PATHS` を、パスキーの有効・無効で決める関数 `allowedAuthPaths(passkeyEnabled)` にする。有効なときだけ GET に `/passkey/generate-register-options`・`/passkey/generate-authenticate-options`・`/passkey/list-user-passkeys`、POST に `/passkey/verify-registration`・`/passkey/verify-authentication`・`/passkey/delete-passkey` を足す。`/passkey/update-passkey` は足さず、`disabledPaths` にも入れる（重ねてかける）。無効なときはプラグインも入れない
- **登録の名前**（before、`/passkey/generate-register-options` の query の `name` と `/passkey/verify-registration` の body の `name`）: `src/shared/schemas/passkey.ts`（新規）の `passkeyNameSchema`（NFKC → 前後の空白を除く → 1〜32 コードポイント → 改行・制御文字・`\p{Cf}` を拒否。A4 の `displayNameSchema` と同じ規則で上限だけ違う）で確かめ、だめなら 400（`INVALID_PASSKEY_NAME`）。名前がないときは `"パスキー"` にする
- **セッションを作らせない**（before、`/passkey/verify-registration`）: 本文を `{ response, name }` だけにする（A3 の `replaceBody` と同じ。`createSession` を捨てる）
- **削除の fresh**（before、`/passkey/delete-passkey`）: `getSessionFromCtx` のセッションの `createdAt` が `freshAge` を過ぎていたら 403（`SESSION_NOT_FRESH`。登録と同じコード）。同時に、削除する行を `id` と `userId = セッションのユーザー` で引いて名前を控える（ほかのユーザーの行なら控えない。削除そのものはプラグインの `requireResourceOwnership` が断る）
- **通知**（after）: `/passkey/verify-registration` が成功（`ctx.context.returned` がパスキーの行）したら `passkey-added`、`/passkey/delete-passkey` が成功し、控えた名前があれば `passkey-removed` を、セッションのユーザーのアドレスに送る。送信は A3b の `runDetached`（応答と切り離し、失敗はログだけ）。控えは、リクエストの `ctx` をキーにした `WeakMap` に持つ（モジュールの変数にリクエストをまたいで残さない）
- **ロックの解除**（after、`/passkey/verify-authentication`）: `ctx.context.newSession` があれば、そのユーザーのアドレス（正規化済み）と `clientIpKey` で `otpEvents.recordUnlocked` を呼ぶ（今の OTP のログイン成功と同じ処理）
- **rateLimit の customRules**: `/passkey/verify-authentication` 10 回/分、`/passkey/generate-authenticate-options` 20 回/分（ログイン画面を開くたびに Conditional UI が呼ぶ）、`/passkey/generate-register-options`・`/passkey/verify-registration`・`/passkey/delete-passkey` 10 回/分。キーは今と同じ IP（`ipAddressHeaders`・/64）
- GET の 2 つ（オプションの取得）はオリジンの確認がかからない。状態の変化はチャレンジの行（`authVerifications`）と challenge の Cookie を作るだけで、登録・ログインの成立は POST の確認（オリジンの確認がかかる）でしか起きない。行が増えるのは rateLimit で抑え、期限切れの行は Better Auth が消す

### D5. クライアント（`client.ts`・`AuthContext`）

- `createAuthClient({ plugins: [emailOTPClient(), passkeyClient()] })`。パスキーが無効でもクライアントのプラグインは入れておく（呼ばなければ通信しない）
- `AuthContext` に `sessionCreatedAt: Date | null` を足す（`useSession` の `session.createdAt`）。画面での fresh の判定（`isSessionFresh(createdAt, now)`、`src/lib/auth/` の純粋関数。サーバーと同じ 10 分）に使う。サーバーが正で、画面の判定は案内のためだけ
- WebAuthn の対応の判定は `src/lib/auth/webauthnSupport.ts`（新規）にまとめる: `supportsWebAuthn()`（`window.PublicKeyCredential` がある）、`supportsConditionalUI()`（`PublicKeyCredential.isConditionalMediationAvailable?.()`）、`hasPlatformAuthenticator()`（`isUserVerifyingPlatformAuthenticatorAvailable()`）。テストで差し替えられるようにする
- 名前の推定 `passkeyNameFromUserAgent(ua)`（`src/lib/auth/`、純粋関数）: iPhone・iPad（`Macintosh` かつタッチ対応の iPadOS も含める）・Mac・Android・Windows、ほかは「パスキー」

### D6. 設定画面のパスキーの欄（A5a）

- `src/components/features/settings/PasskeySection.tsx`（新規）を、設定画面のアカウント欄の下に置く。`isPasskeyEnabled()` が false なら何も描かない
- 一覧は `authClient.useListPasskeys()`（登録・削除・ログアウトで取り直される。プラグインの `atomListeners`）。名前と登録日（`createdAt` を `YYYY/MM/DD`）。名前は React のテキストとして出す
- 「＋ パスキーを追加」: `isSessionFresh` でなければ再ログインの案内（D6 の下）を出す。fresh なら `authClient.passkey.addPasskey({ name: passkeyNameFromUserAgent(navigator.userAgent) })`。サーバーが `SESSION_NOT_FRESH` を返したときも同じ案内を出す。取り消し（`REGISTRATION_CANCELLED`・`NotAllowedError`）は文言を出すだけ
- 「削除」: 確認のダイアログ（今の設定画面の確認のダイアログと同じ部品）→ `authClient.passkey.deletePasskey({ id })`。fresh でなければ同じ案内
- 再ログインの案内: 「安全のため、もう一度ログインしてください（パスキーの追加と削除は、ログインから 10 分以内だけできます）」と「ログインし直す」。押すと `/login?callbackUrl=/settings` に移る。ログイン画面はログイン中でもそのまま使え、ログインの成功で新しいセッションの Cookie に置き換わる（D10 のリスク）

### D7. ログイン画面（A5b）

- `LoginForm` に「パスキーでログイン」のボタン（`data-testid="passkey-login"`）を、移行の案内とメールの入力欄の間に置く。`isPasskeyEnabled() && supportsWebAuthn()` のときだけ。オフライン・処理中は押せない
- メールの入力欄の `autoComplete` を、パスキーが有効なら `"username webauthn"` にする（無効なら今の `"username"`）
- マウント時に `supportsConditionalUI()` なら `authClient.signIn.passkey({ autoFill: true })` を 1 回呼ぶ。候補を選ばずにメールで進めた・取り消したときは何も出さない。ボタンを押したときは、`@simplewebauthn/browser` が前の要求を中止してから `signIn.passkey()` を呼ぶ
- 成功したら、コードのときと同じく `window.location.assign(safeCallbackPath(callbackUrl, origin))`。ゲストのデータの取り込みと表示名の設定への誘導は、読み込み直した先で今のしくみが動く
- エラーの文言は `otpMessages.ts` に足す: 取り消し・失敗（`AUTH_CANCELLED`・`AUTHENTICATION_FAILED`・`NotAllowedError` など）は「パスキーでのログインを中止しました。メールでログインできます」、`PASSKEY_NOT_FOUND` は「このパスキーは使えません。メールのコードでログインしてください」、429 は今の「しばらく時間をおいてからお試しください」

### D8. 登録を勧めるボトムシート（A5b）

- `src/components/auth/PasskeyPrompt.tsx`（新規）を `providers.tsx` の `OnboardingGate` の隣に置く
- 出す条件（すべて）: `isPasskeyEnabled()`、`status === "authenticated"`、`user.name !== ""`、ゲストのデータの取り込みが片づいている（A4 の D3 と同じ判定。取り込みの後の読み込み直しで消えないように）、`isSessionFresh(sessionCreatedAt)`、`hasPlatformAuthenticator()`、パスキーが 0 件（`useListPasskeys`）、`localStorage` の `passkey-prompt-dismissed:<userId>` がない、今のパスが `/login`・`/onboarding`・`/~offline` でない
- 「あとで」: `localStorage` に `passkey-prompt-dismissed:<userId>` を書いて閉じる。ログアウトで消さない（端末ごとの好み）
- 「パスキーを登録」: D6 と同じ `addPasskey`。成功したら閉じて「パスキーを登録しました」。取り消し・失敗は文言を出して開いたまま
- 文言は proposal の未確定事項 6

### D9. E2E とリリース

- E2E は `e2e/auth/passkey.spec.ts`（chromium-auth だけ）。CDP の `WebAuthn.enable` と `WebAuthn.addVirtualAuthenticator`（`protocol: "ctap2"`・`transport: "internal"`・`hasResidentKey: true`・`hasUserVerification: true`・`isUserVerified: true`・`automaticPresenceSimulation: true`）を使う。UV なしの確かめは `isUserVerified: false` の認証器で行う。パスキーの登録はログインの直後（fresh）に行う
- 10 分を過ぎたセッションは、実 DB のテスト（`*.db.test.ts`）で `auth_sessions.created_at` を 11 分前に書き換えて確かめる。画面の案内は、`sessionCreatedAt` を差し替えたコンポーネントのテストで確かめる
- 段階: **A5a**（D1〜D6。サーバー・環境変数・設定画面・通知）→ **A5b**（D7・D8）。どちらも develop の Preview ではパスキーが無効なので、Preview では UI が出ないこと・`/api/auth/passkey/*` が 404 なことを確かめる。**A5b が develop に入るまで main へは出さない**（ログインできないパスキーを登録させないため）
- 本番（R2）: main へのマージの前に、Vercel の Production に `PASSKEY_RP_ID=list.kounoco.net` と `NEXT_PUBLIC_PASSKEY_ENABLED=true` を入れる（`NEXT_PUBLIC_` はビルド時に埋め込まれるので、先に入れてからデプロイする。入れずにマージしても、パスキーが無効のまま動く）。デプロイの後、自分の端末で「登録 → 通知のメール → ログアウト → パスキーでログイン → 設定で削除 → 通知のメール」を確かめる
- 戻し方: Vercel の Instant Rollback か、`NEXT_PUBLIC_PASSKEY_ENABLED` を消して再デプロイ。`passkeys` の行は残っても害はない

### D10. コンテキストと層

- 認証は今と同じく `src/infrastructure/auth/`（Better Auth の設定と hooks）。業務の規則（名前の検証・fresh の判定・名前の推定）は `src/shared/schemas/passkey.ts` と `src/lib/auth/` の純粋関数に置き、Better Auth・Drizzle を import しない。画面は `src/components/auth/`・`src/components/features/settings/`。依存の向きは 画面 → `authClient` → `/api/auth`、サーバーの hooks → `OtpEventRepository`（identity の infrastructure）・`EmailSender`

## Risks / Trade-offs

- [再ログインの前のセッションが DB に残る] → 「ログインし直す」はログアウトせずに新しいセッションを作るので、前のセッションの行は期限（30 日）まで残る。Cookie は新しいものに置き換わるのでこの端末からは使われない。前のセッションの Cookie を盗まれていた場合の対処は「すべての端末からログアウト」（通知の文面で案内している）。ログアウトしてからログインさせると、ゲストに戻すときの状態の消去が走って手間が増えるため、こちらを選ぶ
- [Conditional UI が画面を開くたびにチャレンジの行を作る] → 20 回/分の rateLimit と、Better Auth の期限切れの行の削除で抑える
- [`PASSKEY_RP_ID` を親のドメインにできない] → `kounoco.net` のほかのサブドメインでパスキーを共有しない。アプリのホストを変えるときはパスキーの登録し直しが要る（メールのコードで入って登録し直す）
- [`@better-auth/passkey` が `better-auth` と同じ版に縛られる] → 両方を同時に上げる（Dependabot のグループに入れる）
