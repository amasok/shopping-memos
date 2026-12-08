import { createAuthClient } from "better-auth/react"
import { emailOTPClient } from "better-auth/client/plugins"
import { passkeyClient } from "@better-auth/passkey/client"

/**
 * Better Auth のクライアント（#61 A3a 4.1。design の D2）
 *
 * 呼ぶのは /api/auth の許可リストのパスだけ。baseURL は省略し、開いているオリジンの /api/auth を使う。
 * パスキー（#61 A5 の D5）のプラグインは、無効なときも入れておく（呼ばなければ通信しない）
 */
export const authClient = createAuthClient({
  plugins: [emailOTPClient(), passkeyClient()],
})
