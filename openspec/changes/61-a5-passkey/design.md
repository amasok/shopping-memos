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
- **登録のユーザー名**（before、`/passkey/generate-register-options`）: query の `name` を消す。プラグインは `userName: ctx.query?.name || user.name` で WebAuthn の `user.name` を決める（index.mjs）ので、残すと OS のパスキーの選択に「iPhone」が出て、共有の端末でだれのパスキーか見分けられない。消せば `user.name`（DB の `users.name` ではなく、プラグインが渡すセッションのユーザーのメールアドレス。実装で確かめ、メールアドレスでなければ `user.email` を入れる）になる。クライアントの `addPasskey({ name })` は name を query にも送るので、サーバーで消すことに頼る
- **登録の名前**（before、`/passkey/verify-registration` の body の `name` だけ）: `src/shared/schemas/passkey.ts`（新規）の `passkeyNameSchema`（NFKC → 前後の空白を除く → 1〜32 コードポイント → 改行・制御文字・`\p{Cf}` を拒否。A4 の `displayNameSchema` と同じ規則で上限だけ違う）で確かめ、だめなら 400（`INVALID_PASSKEY_NAME`）。名前がないときは `"パスキー"` にする
- **セッションを作らせない**（before、`/passkey/verify-registration`）: 本文を `{ response, name }` だけにする（A3 の `replaceBody` と同じ。`createSession` を捨てる）
- **削除は before で自分で行う**（`/passkey/delete-passkey`）: `getSessionFromCtx` のセッションの `createdAt` から 600 秒以上なら 403（`SESSION_NOT_FRESH`。登録と同じコード）。回数の上限（下）を確かめた後、`DELETE FROM passkeys WHERE id = $1 AND user_id = <セッションのユーザー> RETURNING name` を実行する。消せた行があれば `passkey-removed` を送り（名前が NULL でも送る）、`{ status: true }` を返してプラグインの処理を打ち切る（A3 の before が `{ success: true }` を返して打ち切るのと同じ）。消せた行がなければ 404（`PASSKEY_NOT_FOUND`）。before と after の `ctx` は別のオブジェクト（`runBeforeHooks` がコピーを渡し、after の前に作り直す）なので、before から after へ控えを渡さない。同時の二重の削除も、RETURNING で 1 回だけ行が返るので通知は 1 通になる
- **登録の通知**（after、`/passkey/verify-registration`）: 成功（`ctx.context.returned` がパスキーの行）したら `passkey-added` を、セッションのユーザーのアドレスに送る。送信は A3b の `runDetached`（応答と切り離し、失敗はログだけ）
- **件数と登録の回数の上限**（before、`/passkey/generate-register-options`・`/passkey/verify-registration`）: そのユーザーの `passkeys` が 10 件なら 400（`PASSKEY_LIMIT`。insert はプラグインが lock の外で行うので、同時の登録でわずかに超えることは受け入れる）。登録の確認は、**before でセッションがあり 600 秒未満であることを先に確かめ**（なければ 401・403 を返し、数えない。プラグインの fresh の確認より前に断る）、その後に `OtpEventRepository` に足す `guardPasskeyRegistration(email, ip, now)` で、advisory lock の中で「直近 24 時間の `passkey_registered` をユーザー（`email_hash`）と IP で数える → 上限（5・10）なら断る → 1 行記録する」を行う（応答の検証に失敗した呼び出しも数える）。オプションの取得は数えずに確かめるだけ。超えたら 429（`PASSKEY_CHANGE_LIMIT`）。**削除は回数で止めない**（乗っ取った人が本人の枠を使い切り、本人が犯人のパスキーを消せなくなるのを防ぐ。削除の通知は「登録の回数 + 持っている件数」で頭打ちになる。連打は IP の 10 回/分の rateLimit で抑える）。`otp_events.kind` は text なので列の追加は要らない。古い行は今の 30 日の掃除で消える
- **送信数の監視**: 通知を送るたびに `passkey_notified` を記録し、`checkAlert` の数に `sent` と合わせて数える（Resend の 1 日の枠をパスキーの通知でも使うため）
- **ログイン中のパスキーの認証は本人のパスキーだけ**（before、`/passkey/verify-authentication`。2026-12-08 の変更）: `getSessionFromCtx` で今のセッションがあれば、body の `response.id`（credential ID）で `passkeys` を引き、行がないか `user_id` がセッションのユーザーと違えば 403（`PASSKEY_USER_MISMATCH`）を返して打ち切る。プラグインの `verify-authentication` は、オプションの取得の時のユーザー（`userData.id`）と応答のパスキーの持ち主を比べず、`passkey.userId` で新しいセッションを作って Cookie を置き換えるため、ここで止めないと別の家族に切り替わる。プラグインは同じ credential ID の行の公開鍵で署名を確かめるので、before で credential ID の持ち主を確かめれば、確かめた鍵の持ち主と一致する。セッションがなければ（ふつうのログイン）確かめない
- **確かめ直しは新しいセッションを作る**（2026-12-08 の変更。指示の 2 の「新しいセッションを作るか、今のセッションを fresh にするか」）: プラグインの `verify-authentication` がそのまま新しいセッション（`createdAt` が今）を作って Cookie を置き換えるので、それに合わせて**新しいセッションを作る**側にする。今のセッションの `createdAt` を書き換える方式は、プラグインの処理を打ち切って自前で署名を確かめ直すことになり、counter の更新・チャレンジの消費を二重に持つことになるため選ばない。前のセッションの行は、メールのコードでのログインし直しと同じく期限まで残る（リスクの節）。オプションの取得（`generate-authenticate-options`）は、セッションがあると本人のパスキーだけを `allowCredentials` に入れるので、OS の選択にもほかの家族のパスキーは出ない。回数の上限と UV の必須は、ログインと同じ API なのでそのままかかる
- **ロックの解除**（after、`/passkey/verify-authentication`）: `ctx.context.newSession` があれば、そのユーザーのアドレス（正規化済み）と `clientIpKey` で `otpEvents.recordUnlocked` を呼ぶ（今の OTP のログイン成功と同じ処理）
- **rateLimit の customRules**: `/passkey/verify-authentication` 10 回/分、`/passkey/generate-authenticate-options` 20 回/分（ログイン画面を開くたびに Conditional UI が呼ぶ）、`/passkey/generate-register-options`・`/passkey/verify-registration`・`/passkey/delete-passkey` 10 回/分（ユーザーごと・24 時間の登録の上限は上の `guardPasskeyRegistration`）。キーは今と同じ IP（`ipAddressHeaders`・/64）
- GET の 2 つ（オプションの取得）はオリジンの確認がかからない。状態の変化はチャレンジの行（`authVerifications`）と challenge の Cookie を作るだけで、登録・ログインの成立は POST の確認（オリジンの確認がかかる）でしか起きない。行が増えるのは rateLimit で抑え、期限切れの行は Better Auth が消す

### D5. クライアント（`client.ts`・`AuthContext`）

- `createAuthClient({ plugins: [emailOTPClient(), passkeyClient()] })`。パスキーが無効でもクライアントのプラグインは入れておく（呼ばなければ通信しない）
- `AuthContext` に `sessionCreatedAt: Date | null` を足す（`useSession` の `session.createdAt`）。画面での fresh の判定（`isSessionFresh(createdAt, now)`、`src/lib/auth/` の純粋関数。サーバーと同じく 600 秒未満）は、ボトムシートを出すかどうかにだけ使う（端末の時計がずれていても、追加・削除はサーバーの `SESSION_NOT_FRESH` で決まる）
- WebAuthn の対応の判定は `src/lib/auth/webauthnSupport.ts`（新規）にまとめる: `supportsWebAuthn()`（`window.PublicKeyCredential` がある）、`supportsConditionalUI()`（`PublicKeyCredential.isConditionalMediationAvailable?.()`）、`hasPlatformAuthenticator()`（`isUserVerifyingPlatformAuthenticatorAvailable()`）。テストで差し替えられるようにする
- 名前の推定 `passkeyNameFromUserAgent(ua)`（`src/lib/auth/`、純粋関数）: iPhone・iPad（`Macintosh` かつタッチ対応の iPadOS も含める）・Mac・Android・Windows、ほかは「パスキー」

### D6. 設定画面のパスキーの欄（A5a）

- `src/components/features/settings/PasskeySection.tsx`（新規）を、設定画面のアカウント欄の下に置く。`isPasskeyEnabled()` が false なら何も描かない
- 一覧は `authClient.useListPasskeys()`（登録・削除・ログアウトで取り直される。プラグインの `atomListeners`）。名前と登録日（`createdAt` を `YYYY/MM/DD`）。名前は React のテキストとして出す
- 「＋ パスキーを追加」: `authClient.passkey.addPasskey({ name: passkeyNameFromUserAgent(navigator.userAgent) })`。サーバーはオプションの取得（GET。OS のダイアログの前）で `SESSION_NOT_FRESH` を返すので、それを受けて再ログインの案内（下）を出す。`ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED`（この端末で登録済み）は「この端末のパスキーはもう登録されています」、`PASSKEY_LIMIT`・`PASSKEY_CHANGE_LIMIT` は「パスキーの登録の上限に達しました。しばらく時間をおいてください」、ほかのコード（取り消しの `ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY`・`ERROR_CEREMONY_ABORTED` など）はまとめて「パスキーの登録を中止しました」
- 「削除」: 確認のダイアログ（今の設定画面の確認のダイアログと同じ部品）→ `authClient.passkey.deletePasskey({ id })`。`SESSION_NOT_FRESH` なら同じ案内
- **パスキーでの確かめ直し**（2026-12-08 の変更）: 追加・削除で `SESSION_NOT_FRESH` を受けたら、一覧にパスキーが 1 つ以上あり `supportsWebAuthn()` なら、確認のダイアログ「安全のため、パスキーで本人の確認をしてください」（「パスキーで確認」「キャンセル」）を出す。「パスキーで確認」で `authClient.signIn.passkey()` を呼び、成功したら（新しいセッションの Cookie になる）押されていた操作（追加か、その行の削除）をそのまま続ける。取り消し・失敗（`PASSKEY_USER_MISMATCH` を含む）なら、下の再ログインの案内に替える。パスキーが 0 件、または非対応なら、ダイアログを出さずに再ログインの案内を出す。追加を続けるときの `navigator.credentials.create` は、確認の `get` と同じ 1 回のタップの中で呼ぶことになる。ブラウザがユーザーの操作が要ると断った場合は「パスキーの登録を中止しました」になるが、セッションはもう 10 分以内なので、もう一度「パスキーを追加」を押せば登録できる
- 再ログインの案内: 「安全のため、もう一度ログインしてください（パスキーの追加と削除は、ログインから 10 分以内だけできます）」と「ログインし直す」。押すと `/login?reauth=1&callbackUrl=/settings` に移る。再ログインのモードでは、`LoginForm` がメールアドレスの入力欄を `AuthContext` の今のユーザーのアドレスで埋めて読み取り専用にし、パスキーのボタンと Conditional UI を出さない（共有の端末で、ほかの家族のパスキーや別のアドレスに切り替わり、ログアウトの後始末（merge 済みの印・選んでいたグループの消去）を通らずに別のユーザーになるのを防ぐ）。ログインしていなければ通常のモードと同じ。ログインの成功で新しいセッションの Cookie に置き換わる（リスクの節）

### D7・D8（A5b）

ログイン画面とボトムシートの設計は `design-a5b.md` に分けた（design.md の大きさの上限のため）。

### D9. E2E とリリース

- E2E は `e2e/auth/passkey.spec.ts`（chromium-auth だけ）。CDP の `WebAuthn.enable` と `WebAuthn.addVirtualAuthenticator`（`protocol: "ctap2"`・`transport: "internal"`・`hasResidentKey: true`・`hasUserVerification: true`・`isUserVerified: true`・`automaticPresenceSimulation: true`）を使う。`isUserVerified: false` の認証器では、UV が required なのでブラウザが登録・ログインを断る（サーバーの UV の確認には届かない）。サーバーの UV の確認は、`@simplewebauthn/server` のテスト用の鍵で UV のフラグのない応答を組み立てた実 DB のテストで確かめる。E2E のパスキーのリクエストには `x-real-ip` をテストごとに変えて付け、IP ごとの rateLimit に当たらないようにする。パスキーの登録はログインの直後（fresh）に行う
- 10 分を過ぎたセッションでのパスキーでの確かめ直しも E2E にせず、実 DB のテスト（本人のパスキーの応答で新しいセッションになり登録・削除できる、別のユーザーのパスキーの応答は 403 でセッションが作られない）とコンポーネントのテスト（ダイアログ → `signIn.passkey` → 操作を続ける、取り消しで再ログインの案内、0 件・非対応では案内だけ）に分ける
- 10 分を過ぎたセッションは、実 DB のテスト（`*.db.test.ts`）で `auth_sessions.created_at` を 11 分前に書き換えて確かめる。「ログインし直す」の流れは E2E にせず、コンポーネントのテスト（`SESSION_NOT_FRESH` で案内が出る、押すと `/login?reauth=1&callbackUrl=/settings` に移る、再ログインのモードでアドレスが固定される）と、実 DB のテスト（古いセッションのユーザーが新しくログインしたセッションなら登録できる）に分ける
- 段階: **A5a**（D1〜D6。サーバー・環境変数・設定画面・通知）→ **A5b**（D7・D8）。どちらも develop の Preview ではパスキーが無効なので、Preview では UI が出ないこと・`/api/auth/passkey/*` が 404 なことを確かめる。本番の `NEXT_PUBLIC_PASSKEY_ENABLED` は A5b が main に出るまで入れない（ログインできないパスキーを登録させないため）。入れていない間は UI が出ず API も 404 なので、A5a だけを含む develop を main へ出してもよい（2026-12-08 ユーザー承認）
- 本番（R2）: main へのマージの前に、Vercel の Production に `PASSKEY_RP_ID=list.kounoco.net` と `NEXT_PUBLIC_PASSKEY_ENABLED=true` を入れる（`NEXT_PUBLIC_` はビルド時に埋め込まれるので、先に入れてからデプロイする。入れずにマージしても、パスキーが無効のまま動く）。デプロイの後、自分の端末で「登録 → 通知のメール → ログアウト → パスキーでログイン → 設定で削除 → 通知のメール」を確かめる
- 戻し方: Vercel の Instant Rollback か、`NEXT_PUBLIC_PASSKEY_ENABLED` を消して再デプロイ。`passkeys` の行は残っても害はない

### D10. コンテキストと層

- 認証は今と同じく `src/infrastructure/auth/`（Better Auth の設定と hooks）。業務の規則（名前の検証・fresh の判定・名前の推定）は `src/shared/schemas/passkey.ts` と `src/lib/auth/` の純粋関数に置き、Better Auth・Drizzle を import しない。画面は `src/components/auth/`・`src/components/features/settings/`。依存の向きは 画面 → `authClient` → `/api/auth`、サーバーの hooks → `OtpEventRepository`（identity の infrastructure）・`EmailSender`

## Risks / Trade-offs

- [件数・回数の上限] → 家族のアプリで、1 人 10 件・1 日 5 回の登録は足りる。値は proposal の未確定事項 7。乗っ取った人が登録の枠を使い切ると、本人はその日パスキーを新しく登録できないが、犯人のパスキーの削除とメールのコードのログインはできる
- [再ログインの前のセッションが DB に残る] → 「ログインし直す」はログアウトせずに新しいセッションを作るので、前のセッションの行は期限（30 日）まで残る。Cookie は新しいものに置き換わるのでこの端末からは使われない。前のセッションの Cookie を盗まれていた場合の対処は「すべての端末からログアウト」（通知の文面で案内している）。ログアウトしてからログインさせると、ゲストに戻すときの状態の消去が走って手間が増えるため、こちらを選ぶ
- [Conditional UI が画面を開くたびにチャレンジの行を作る] → 20 回/分の rateLimit と、Better Auth の期限切れの行の削除で抑える
- [`PASSKEY_RP_ID` を親のドメインにできない] → `kounoco.net` のほかのサブドメインでパスキーを共有しない。アプリのホストを変えるときはパスキーの登録し直しが要る（メールのコードで入って登録し直す）
- [`@better-auth/passkey` が `better-auth` と同じ版に縛られる] → 両方を同時に上げる（Dependabot のグループに入れる）
