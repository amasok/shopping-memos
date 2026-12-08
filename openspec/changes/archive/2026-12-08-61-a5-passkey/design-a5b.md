# Design（A5b）: ログイン画面・登録を勧めるボトムシート

`design.md` の続き。D1〜D6・D9・D10 は `design.md` にある。

### D7. ログイン画面（A5b）

- `LoginForm` に「パスキーでログイン」のボタン（`data-testid="passkey-login"`）を、移行の案内とメールの入力欄の間に置く。`isPasskeyEnabled() && supportsWebAuthn()` のときだけ。オフライン・処理中は押せない
- メールの入力欄の `autoComplete` を、パスキーが有効なら `"username webauthn"` にする（無効なら今の `"username"`）
- マウント時に `supportsConditionalUI()` なら `authClient.signIn.passkey({ autoFill: true })` を 1 回呼ぶ。候補を選ばずにメールで進めた・取り消したときは何も出さない。ボタンを押したときは、`@simplewebauthn/browser` が前の要求を中止してから `signIn.passkey()` を呼ぶ
- 成功したら、コードのときと同じく `window.location.assign(safeCallbackPath(callbackUrl, origin))`。ゲストのデータの取り込みと表示名の設定への誘導は、読み込み直した先で今のしくみが動く
- エラーの文言は `otpMessages.ts` に足す: `PASSKEY_NOT_FOUND` は「このパスキーは使えません。メールのコードでログインしてください」、429 は今の「しばらく時間をおいてからお試しください」、ほかのコード（取り消しの `ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY`、中止の `ERROR_CEREMONY_ABORTED`、`AUTH_CANCELLED`・`AUTHENTICATION_FAILED` など。表にないものすべて）は「パスキーでのログインを中止しました。メールでログインできます」
- 自動の候補の要求（autoFill）が失敗したとき（429・中止を含む）は、何も出さない

### D8. 登録を勧めるボトムシート（A5b）

- `src/components/auth/PasskeyPrompt.tsx`（新規）を `providers.tsx` の `OnboardingGate` の隣に置く
- 出す条件（すべて）: `isPasskeyEnabled()`、`status === "authenticated"`、`user.name !== ""`、ゲストのデータの取り込みが片づいている（A4 の D3 と同じ判定。取り込みの後の読み込み直しで消えないように）、`isSessionFresh(sessionCreatedAt)`、`hasPlatformAuthenticator()`、パスキーが 0 件（`useListPasskeys`）、`localStorage` の `passkey-prompt-dismissed:<userId>` がない、今のパスが `/login`・`/onboarding`・`/~offline` でない
- 「あとで」: `localStorage` に `passkey-prompt-dismissed:<userId>` を書いて閉じる。ログアウトで消さない（端末ごとの好み）
- 「パスキーを登録」: D6 と同じ `addPasskey`。成功したら閉じて「パスキーを登録しました」。取り消し・失敗は文言を出して開いたまま
- 文言は proposal の未確定事項 6
