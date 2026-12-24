import type { CreateGroupInput } from "@/shared/schemas/group"
import { generateGroupKey, importGroupValueKey, type IdentityKey, type ValueKey } from "../../domain/crypto"
import { wipe } from "./groupChain"
import { ownHandover, sealNameOf } from "./groupHandover"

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
    return {
      name: await sealNameOf(groupId, await importGroupValueKey(key), name),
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
