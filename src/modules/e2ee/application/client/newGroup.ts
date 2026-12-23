import type { CreateGroupInput } from "@/shared/schemas/group"
import {
  decryptValue,
  encryptValue,
  generateGroupKey,
  importGroupValueKey,
  type IdentityKey,
  type ValueKey,
} from "../../domain/crypto"
import type { E2eeCell } from "../../domain/encryptedColumns"
import { wipe } from "./groupChain"
import { GroupKeyWrapError, ownHandover } from "./groupHandover"

export type NewEncryptedGroup = CreateGroupInput & { encryption: NonNullable<CreateGroupInput["encryption"]> }

/**
 * 最初から切り替え済みのグループを作る入力（#300。design-migration.md の「新しいグループ」）。
 * グループの ID は暗号文の追加データに要るので、端末が決める。identityProof が入るので、ログや画面の状態に残さない
 */
export async function createNewGroup(
  userId: string,
  own: ValueKey,
  identity: IdentityKey,
  name: string
): Promise<NewEncryptedGroup> {
  const groupId = crypto.randomUUID()
  const key = generateGroupKey(groupId, 1)
  try {
    const valueKey = await importGroupValueKey(key)
    const cell: E2eeCell = { table: "groups", column: "name", rowId: groupId }
    const sealedName = await encryptValue(valueKey, cell, name)
    if ((await decryptValue(valueKey, cell, sealedName)) !== name.toWellFormed()) throw new GroupKeyWrapError()
    return {
      name: sealedName,
      encryption: {
        groupId,
        identityProof: identity.proof,
        keyId: key.keyId,
        ...(await ownHandover(key, own, userId, identity)),
        expectedUserId: userId,
      },
    }
  } finally {
    wipe([key])
  }
}
