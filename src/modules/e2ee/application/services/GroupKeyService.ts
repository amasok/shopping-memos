import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type {
  RewrapAfterResetInput,
  RotateGroupKeyInput,
  SaveSelfWrapInput,
  StartGroupEncryptionInput,
} from "@/shared/schemas/groupKeys"
import type { GroupEncryptionState } from "@/shared/schemas/sync"
import { groupEncryptionState } from "../../domain/groupEncryption"
import type {
  GroupKeyRepository,
  GroupKeyWrap,
  LockedGroup,
  MemberKeyState,
  OwnChainKey,
  StoredIdentity,
} from "../../domain/repositories/GroupKeyRepository"
import { requireGroupAccess, withMemberLock } from "./groupKeyGuards"
import { E2eeError, matchesHash } from "./keySetGuards"

/** グループの鍵の状態。包みと鎖は本人の分だけ、公開鍵と証しは同じグループのメンバーにだけ返す */
export interface GroupKeyStateView {
  state: GroupEncryptionState
  currentKeyId: string | null
  rotationNeeded: boolean
  /** 新しく切り替えを始めてよいか（スイッチ） */
  startAllowed: boolean
  chain: OwnChainKey[]
  members: MemberKeyState[]
}

type Recipients = Pick<StartGroupEncryptionInput, "self" | "others">

/** 2 つの ID の並びが、重なりなしの同じ集まりか */
function isSameSet(ids: readonly string[], expected: readonly string[]): boolean {
  const set = new Set(ids)
  return set.size === ids.length && ids.length === expected.length && expected.every((id) => set.has(id))
}

/** 包みの相手の公開鍵が、どれも今の登録と同じか（作り直した人に、開けない包みを入れない） */
function hasCurrentPublicKeys(
  userId: string,
  { self, others }: Recipients,
  identities: ReadonlyMap<string, StoredIdentity>
): boolean {
  return [{ userId, publicKey: self.publicKey }, ...others].every(
    (recipient) => identities.get(recipient.userId)?.publicKey === recipient.publicKey
  )
}

function toWraps(userId: string, { self, others }: Recipients): GroupKeyWrap[] {
  return [
    { userId, sealed: null, selfWrapped: self.selfWrapped, memberProof: self.memberProof },
    ...others.map(({ userId: other, sealed, memberProof }) => ({
      userId: other,
      sealed,
      selfWrapped: null,
      memberProof,
    })),
  ]
}

/** 応答を受け取れなかった端末の送り直しか（同じ鍵が、このグループの今の鍵になっている） */
async function isInstalled(locked: LockedGroup, keyId: string, version: number, accessHash: string): Promise<boolean> {
  if (locked.group.currentKeyId !== keyId) return false
  const key = await locked.key(keyId)
  return key !== null && key.version === version && key.accessHash === accessHash
}

/** グループの鍵の受け渡し（#300。design.md の D1・D2・D5）。userId はログイン中の本人のもの */
export class GroupKeyService {
  private readonly now: () => Date

  constructor(
    private readonly deps: { repository: GroupKeyRepository; canStart: () => boolean; now?: () => Date }
  ) {
    this.now = deps.now ?? (() => new Date())
  }

  async getState(userId: string, groupId: string): Promise<GroupKeyStateView> {
    const found = await this.deps.repository.readState(userId, groupId)
    if (!found) throw new E2eeError(E2EE_ERRORS.groupNotMember)
    return {
      state: groupEncryptionState(found.group),
      currentKeyId: found.group.currentKeyId,
      rotationNeeded: found.group.rotationNeededAt !== null,
      startAllowed: this.deps.canStart(),
      chain: found.chain,
      members: found.members,
    }
  }

  /** 平文のグループの切り替えを始める。全員の準備がそろい、包みの相手が今のメンバーとちょうど同じときだけ */
  start(userId: string, input: StartGroupEncryptionInput): Promise<{ keyId: string }> {
    const { keyId, accessHash, self, others } = input
    const lock = { keySets: "all", group: "update" } as const
    return withMemberLock(this.deps.repository, userId, input.groupId, lock, async (locked) => {
      const identities = await locked.identities(locked.memberIds)
      const own = identities.get(userId)
      if (!own) throw new E2eeError(E2EE_ERRORS.identityMissing)
      if (!matchesHash(input.identityProof, own.proofHash)) throw new E2eeError(E2EE_ERRORS.identityProofInvalid)

      if (locked.group.encryptionStartedAt) {
        if (await isInstalled(locked, keyId, 1, accessHash)) return { keyId }
        throw new E2eeError(E2EE_ERRORS.groupAlreadyStarted)
      }
      if (!this.deps.canStart()) throw new E2eeError(E2EE_ERRORS.groupEncryptionOff)
      const isReady = (id: string) => identities.has(id) && !!locked.keySets.get(id)?.migratedAt
      if (!locked.memberIds.every(isReady)) throw new E2eeError(E2EE_ERRORS.groupNotReady)
      const recipients = [userId, ...others.map((other) => other.userId)]
      if (!isSameSet(recipients, locked.memberIds) || !hasCurrentPublicKeys(userId, input, identities)) {
        throw new E2eeError(E2EE_ERRORS.groupMembersChanged)
      }

      const key = { id: keyId, groupId: locked.group.id, version: 1, previousWrapped: null, accessHash, createdBy: userId }
      if (!(await locked.installKey(key, toWraps(userId, { self, others })))) {
        throw new E2eeError(E2EE_ERRORS.groupKeyExists)
      }
      await locked.startEncryption(this.now())
      return { keyId }
    })
  }

  /** 鍵を入れ替える。版が 1 つ大きく、「包みの相手 + 除く人」が、今の鍵の包みのあるメンバーとちょうど同じときだけ */
  rotate(userId: string, input: RotateGroupKeyInput): Promise<{ keyId: string }> {
    const { newKeyId, version, accessHash, previousWrapped, self, others, excluded } = input
    const lock = { keySets: "all", group: "update" } as const
    return withMemberLock(this.deps.repository, userId, input.groupId, lock, async (locked) => {
      if (await isInstalled(locked, newKeyId, version, accessHash)) return { keyId: newKeyId }
      const current = await requireGroupAccess(locked, input)
      if (version !== current.version + 1) throw new E2eeError(E2EE_ERRORS.groupKeyOutdated)

      const recipients = [userId, ...others.map((other) => other.userId)]
      const identities = await locked.identities(recipients)
      if (
        !isSameSet([...recipients, ...excluded], await locked.wrappedMemberIds(current.id)) ||
        !hasCurrentPublicKeys(userId, input, identities)
      ) {
        throw new E2eeError(E2EE_ERRORS.groupMembersChanged)
      }

      const key = { id: newKeyId, groupId: locked.group.id, version, previousWrapped, accessHash, createdBy: userId }
      if (!(await locked.installKey(key, toWraps(userId, { self, others })))) {
        throw new E2eeError(E2EE_ERRORS.groupKeyExists)
      }
      return { keyId: newKeyId }
    })
  }

  /** 公開鍵で包まれて届いた今の鍵を、本人の DK で包み直したものを置く */
  saveSelfWrap(userId: string, input: SaveSelfWrapInput): Promise<void> {
    const lock = { keySets: "self", group: "share" } as const
    return withMemberLock(this.deps.repository, userId, input.groupId, lock, async (locked) => {
      await requireGroupAccess(locked, input)
      const keySet = locked.keySets.get(userId)
      if (!keySet || keySet.authKeyHash === null) throw new E2eeError(E2EE_ERRORS.noKeys)
      // 作り直しの前の DK で包んだものを置かない
      if (keySet.generation !== input.generation) throw new E2eeError(E2EE_ERRORS.keyOutdated)
      if (!(await locked.saveSelfWrap(input.keyId, userId, input.selfWrapped))) {
        throw new E2eeError(E2EE_ERRORS.groupKeyWaiting)
      }
    })
  }

  /** 作り直しの後に、端末に残した写しの鍵を、新しい DK で包んで登録する（渡し直しは要らない。design.md の D6） */
  rewrapAfterReset(userId: string, input: RewrapAfterResetInput): Promise<void> {
    const lock = { keySets: "self", group: "share" } as const
    return withMemberLock(this.deps.repository, userId, input.groupId, lock, async (locked) => {
      await requireGroupAccess(locked, input)
      const identity = (await locked.identities([userId])).get(userId)
      if (!identity) throw new E2eeError(E2EE_ERRORS.identityMissing)
      if (identity.publicKey !== input.publicKey) throw new E2eeError(E2EE_ERRORS.identityChanged)
      const { selfWrapped, memberProof } = input
      await locked.replaceWrap(input.keyId, { userId, selfWrapped, memberProof })
    })
  }
}
