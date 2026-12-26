import { unwrapDataKey, type KeySetWraps } from "@/modules/e2ee/application/client/keyOperations"
import {
  deriveAuthKey,
  deriveMcpKek,
  deriveMcpProof,
  hashSecretValue,
  wrapKeyBytes,
  type AccountKeyBytes,
  type DataKeyBytes,
} from "@/modules/e2ee/domain/crypto"
import type { IssueMcpTokenInput } from "@/shared/schemas/mcpTokens"
import { formatMcpToken, mcpWrapContext } from "../../domain/token"

export interface PreparedMcpToken {
  /** 利用者に 1 回だけ見せる値。サーバーに送らず、端末の DB・URL・ログにも残さない */
  token: string
  /** サーバーに送る分。authKey が入るので、画面を閉じたら捨てる */
  input: Pick<IssueMcpTokenInput, "id" | "authKey" | "proofHash" | "wrappedDataKey" | "generation">
}

/**
 * 端末でトークンを作り、トークンから導いた鍵で個人のデータの鍵を包む（#304 の design-keys.md の「発行」）。
 * accountKey は、呼ぶ側が使い終わったら消す
 */
export async function prepareMcpToken(
  userId: string,
  keySet: KeySetWraps,
  accountKey: AccountKeyBytes
): Promise<PreparedMcpToken> {
  const { generation } = keySet
  const id = crypto.randomUUID()
  const secret = crypto.getRandomValues(new Uint8Array(32))
  let dataKey: DataKeyBytes | null = null
  try {
    dataKey = await unwrapDataKey(userId, keySet, accountKey)
    return {
      token: formatMcpToken({ id, secret }),
      input: {
        id,
        generation,
        authKey: await deriveAuthKey(accountKey, userId),
        proofHash: await hashSecretValue(await deriveMcpProof(secret, id)),
        wrappedDataKey: await wrapKeyBytes(
          await deriveMcpKek(secret, id),
          mcpWrapContext(userId, id, generation),
          dataKey
        ),
      },
    }
  } finally {
    secret.fill(0)
    dataKey?.fill(0)
  }
}
