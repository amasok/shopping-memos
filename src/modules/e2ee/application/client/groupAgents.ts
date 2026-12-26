import type { GroupAccess } from "@/shared/schemas/groupKeys"
import { deriveGroupAccessValue } from "../../domain/crypto"
import { GroupKeyWaitingError, type GroupKeyring } from "./groupKeyring"

/**
 * 今のグループの鍵を持つことの証し（通行の値）を付けて送る（#428）。外部のエージェントの設定のオンと、許可で使う。
 * この端末が鍵を持たなければ、送らずに GroupKeyWaitingError
 */
export async function sendWithGroupAccess<T>(
  keyring: Pick<GroupKeyring, "withCurrentKey">,
  groupId: string,
  send: (access: Pick<GroupAccess, "groupId" | "keyId" | "accessValue">) => Promise<T>
): Promise<T> {
  const access = await keyring.withCurrentKey(groupId, async (key) => ({
    groupId,
    keyId: key.keyId,
    accessValue: await deriveGroupAccessValue(key),
  }))
  if (!access) throw new GroupKeyWaitingError()
  return send(access)
}
