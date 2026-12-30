import type { CreateGroupInput } from "@/shared/schemas/group"
import { generateGroupKey, importGroupValueKey, wipe, type IdentityKey, type ValueKey } from "../../domain/crypto"
import { ownHandover, sealNameOf } from "./groupHandover"

/** まだグループを作れないが、待てば作れるようになる理由（#438）。文はそのまま画面に出す */
const WAIT_MESSAGES = {
  keys: "鍵を確かめています。少し待ってから、もう一度お試しください",
  personalData: "個人のデータの暗号化が終わると作れます。少し待ってから、もう一度お試しください",
} as const

export class GroupCreationWaitError extends Error {
  constructor(reason: keyof typeof WAIT_MESSAGES) {
    super(WAIT_MESSAGES[reason])
    this.name = "GroupCreationWaitError"
  }
}

/**
 * 最初から切り替え済みのグループを作る入力（#300。design-migration.md の「新しいグループ」）。
 * グループの ID は暗号文の追加データに要るので、端末が決める。identityProof が入るので、ログや画面の状態に残さない
 */
export async function createNewGroup(
  userId: string,
  own: ValueKey,
  identity: IdentityKey,
  name: string
): Promise<CreateGroupInput> {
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
