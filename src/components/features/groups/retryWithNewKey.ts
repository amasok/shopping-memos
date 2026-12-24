import { serverErrorCode } from "@/components/features/e2ee/useE2eeApi"
import { GroupKeyWaitingError } from "@/modules/e2ee/application/client/groupKeyring"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"

/**
 * グループの鍵を使う操作を送る。この端末が鍵の入れ替えをまだ知らなかったら、同期して（鍵を受け取るか入れ替えて）から
 * 1 回だけやり直す
 */
export async function retryWithNewKey<T>(sync: () => Promise<void>, send: () => Promise<T>): Promise<T> {
  try {
    return await send()
  } catch (error) {
    const needsNewKey =
      error instanceof GroupKeyWaitingError || serverErrorCode(error) === E2EE_ERRORS.groupKeyOutdated
    if (!needsNewKey) throw error
    await sync()
    return send()
  }
}
