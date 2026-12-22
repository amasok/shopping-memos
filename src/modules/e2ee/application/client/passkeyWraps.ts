import { deriveAuthKey } from "../../domain/crypto"
import { createPasskeyWrap, openWithPasskey, passkeyWrapOf, type KeySetWraps, type OpenedKeys, type PasskeyPrf } from "./keyOperations"

/** パスキーの包みの出し入れ（e2ee ルーターのうち、ここで使う分） */
export interface PasskeyWrapApi {
  addWrap(input: { authKey: string; credentialId: string; wrapped: string }): Promise<unknown>
  deleteWrap(input: { authKey: string; wrapId: string }): Promise<unknown>
}

/**
 * 鍵を開いた後に、そのパスキーでも開けるようにする。包みがなければ作り、あるのに解けなければ作り直す
 * （包みは上書きできないので、古い包みを論理削除してから足す）。
 * 失敗しても鍵は開いたままで、復旧キーで開けるので、例外にせず false を返す
 */
export async function ensurePasskeyWrap(
  api: PasskeyWrapApi,
  params: { userId: string; keySet: KeySetWraps; opened: OpenedKeys; prf: PasskeyPrf }
): Promise<boolean> {
  const { userId, keySet, opened, prf } = params
  try {
    const existing = passkeyWrapOf(keySet, prf.credentialId)
    if (existing) {
      const works = await openWithPasskey(userId, keySet, prf)
      if (works) {
        works.accountKey.fill(0)
        return true
      }
    }
    const { accountKey, generation } = opened
    const wrapped = await createPasskeyWrap({ userId, generation, accountKey, prf })
    const authKey = await deriveAuthKey(accountKey, userId)
    if (existing) await api.deleteWrap({ authKey, wrapId: existing.id })
    await api.addWrap({ authKey, credentialId: prf.credentialId, wrapped })
    return true
  } catch {
    return false
  }
}
