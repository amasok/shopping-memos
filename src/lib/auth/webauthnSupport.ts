/**
 * WebAuthn の対応の判定（#61 A5。change 61-a5-passkey の design の D5）
 * 画面のテストでは、このモジュールを vi.mock で差し替える。引数の PublicKeyCredential は単体のテスト用
 */

type PublicKeyCredentialLike = {
  isConditionalMediationAvailable?: () => Promise<boolean>
  isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean>
}

function currentPublicKeyCredential(): PublicKeyCredentialLike | undefined {
  return (globalThis as { PublicKeyCredential?: PublicKeyCredentialLike }).PublicKeyCredential ?? undefined
}

/** ブラウザが WebAuthn に対応しているか（window.PublicKeyCredential がある） */
export function supportsWebAuthn(): boolean {
  return typeof currentPublicKeyCredential() === "function"
}

/** メールアドレスの入力欄でパスキーの候補を出せるか（Conditional UI） */
export async function supportsConditionalUI(
  pkc: PublicKeyCredentialLike | undefined = currentPublicKeyCredential()
): Promise<boolean> {
  try {
    return (await pkc?.isConditionalMediationAvailable?.()) === true
  } catch {
    return false
  }
}

/** この端末がプラットフォームの認証器（Face ID・指紋・画面のロック）を使えるか */
export async function hasPlatformAuthenticator(
  pkc: PublicKeyCredentialLike | undefined = currentPublicKeyCredential()
): Promise<boolean> {
  try {
    return (await pkc?.isUserVerifyingPlatformAuthenticatorAvailable?.()) === true
  } catch {
    return false
  }
}
