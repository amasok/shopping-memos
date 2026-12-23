import { isInstalled } from "@/modules/e2ee/application/services/GroupKeyService"
import { requireIdentityProof } from "@/modules/e2ee/application/services/groupKeyGuards"
import { E2eeError } from "@/modules/e2ee/application/services/keySetGuards"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { NewGroupEncryption } from "@/shared/schemas/group"
import type { Group } from "../../domain/entities/Group"
import type { GroupRepository } from "../../domain/repositories/GroupRepository"

/** 最初から切り替え済みのグループを作る（#300。design-migration.md の「新しいグループ」） */
export class EncryptedGroupService {
  constructor(
    private readonly deps: {
      repository: Pick<GroupRepository, "createEncrypted">
      /** 新しく暗号化を始めてよいか（スイッチ） */
      canStart: () => boolean
    }
  ) {}

  /** name は、入力のスキーマが keyId の鍵の値だと確かめたもの */
  async create(userId: string, name: string, encryption: NewGroupEncryption): Promise<Group> {
    const { groupId, identityProof, keyId, accessHash, self } = encryption
    const input = { id: groupId, name, ownerId: userId }
    const group = await this.deps.repository.createEncrypted(input, async (locked, created) => {
      const identity = requireIdentityProof((await locked.identities([userId])).get(userId), identityProof)
      if (!created) {
        // 応答を受け取れなかった端末の送り直し。前からあるグループは、ここからは切り替えない（groupKeys.start で行う）
        if (await isInstalled(locked, keyId, 1, accessHash)) return
        throw new E2eeError(E2EE_ERRORS.groupKeyExists)
      }
      if (!this.deps.canStart()) throw new E2eeError(E2EE_ERRORS.groupEncryptionOff)
      if (!locked.keySets.get(userId)?.migratedAt) throw new E2eeError(E2EE_ERRORS.groupNotReady)
      if (identity.publicKey !== self.publicKey) throw new E2eeError(E2EE_ERRORS.identityChanged)
      const key = { id: keyId, groupId, version: 1, previousWrapped: null, accessHash, createdBy: userId }
      const wrap = { userId, sealed: null, selfWrapped: self.selfWrapped, memberProof: self.memberProof }
      if (!(await locked.installKey(key, [wrap]))) throw new E2eeError(E2EE_ERRORS.groupKeyExists)
      const now = new Date()
      await locked.startEncryption(now)
      await locked.completeMigration(now)
    })
    // ID が、ほかの人のグループのもの
    if (!group) throw new E2eeError(E2EE_ERRORS.groupKeyExists)
    return group
  }
}
