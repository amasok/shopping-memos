import { createHash, randomUUID } from "node:crypto"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { CreateQrInput, JoinByQrInput } from "@/shared/schemas/groupInvites"
import { QR_INVITE_TTL_MS } from "../../domain/groupInvite"
import type {
  ChainKey,
  GroupInviteRepository,
  LockedInviteGroup,
  QrInvite,
} from "../../domain/repositories/GroupInviteRepository"
import { admitMember } from "./GroupAgentsService"
import { requireGroupAccess, requireIdentityProof } from "./groupKeyGuards"
import { E2eeError } from "./keySetGuards"

/** QR を読んだ人に返す、包みと、グループの名前を読むのに要るもの */
export interface OpenedQr {
  groupId: string
  /** `e1.g` の値（切り替え中は平文のこともある）。前の版の鍵で書かれていることもある */
  name: string
  keyId: string
  wrapped: string
  /** 今の鍵から前の版の鍵をたどる鎖 */
  chain: ChainKey[]
  /** 外部のエージェントを使うグループか（#428）。参加の前に、渡るものを見せる */
  agentsOn: boolean
}

/** 照合の値の SHA-256。サーバーにはこれだけを置く */
const hashLookupValue = (value: string) =>
  createHash("sha256").update(Buffer.from(value, "base64url")).digest("base64url")

/** QR コードでの参加と、鍵の渡し直し（#300。design-invite.md）。userId はログイン中の本人のもの */
export class GroupQrService {
  private readonly now: () => Date

  constructor(private readonly deps: { repository: GroupInviteRepository; now?: () => Date }) {
    this.now = deps.now ?? (() => new Date())
  }

  /** QR を作る。鍵を持つメンバーならだれでも作れるが、オーナー以外の QR は、すでにメンバーの人にだけ使える */
  async create(userId: string, input: CreateQrInput): Promise<{ id: string; expiresAt: Date }> {
    const { groupId, keyId, lookupHash, wrapped } = input
    const outcome = await this.deps.repository.withInviteLock(
      groupId,
      { member: userId, group: "update" },
      async (locked) => {
        await requireGroupAccess(locked, input)
        if (locked.group.rotationNeededAt) throw new E2eeError(E2EE_ERRORS.groupKeyOutdated)
        const id = randomUUID()
        const expiresAt = new Date(this.now().getTime() + QR_INVITE_TTL_MS)
        if (!(await locked.replaceQr({ id, keyId, lookupHash, wrapped, createdBy: userId, expiresAt }))) {
          throw new E2eeError(E2EE_ERRORS.groupQrInvalid)
        }
        return { id, expiresAt }
      }
    )
    if (!outcome) throw new E2eeError(E2EE_ERRORS.groupNotMember)
    return outcome.result
  }

  /** 作った人かオーナーが閉じる。もうなければ何もしない */
  async close(userId: string, { groupId, qrId }: { groupId: string; qrId: string }): Promise<void> {
    const outcome = await this.deps.repository.withInviteLock(
      groupId,
      { member: userId, group: "update" },
      (locked) => locked.deleteQr(qrId, userId)
    )
    if (!outcome) throw new E2eeError(E2EE_ERRORS.groupNotMember)
  }

  /** 読んだ QR の包みを返す。まだ参加はしない */
  open(userId: string, lookupValue: string): Promise<OpenedQr> {
    return this.withUsableQr(userId, lookupValue, { keySets: [], group: "share" }, async (locked, qr) => ({
      groupId: locked.group.id,
      name: locked.name,
      keyId: qr.keyId,
      wrapped: qr.wrapped,
      chain: await locked.chainKeys(),
      agentsOn: (await locked.agents()).requestedAt !== null,
    }))
  }

  /** 参加する（すでにメンバーなら、鍵の包みだけを置き換える）。承認は要らない */
  join(userId: string, input: JoinByQrInput): Promise<{ groupId: string }> {
    const { lookupValue, identityProof, publicKey, selfWrapped, memberProof } = input
    const lock = { keySets: [userId], group: "update" } as const
    return this.withUsableQr(userId, lookupValue, lock, async (locked, qr) => {
      const identity = requireIdentityProof((await locked.identities([userId])).get(userId), identityProof)
      if (identity.publicKey !== publicKey) throw new E2eeError(E2EE_ERRORS.identityChanged)
      // すでにメンバーの人の読み直しでは、外部のエージェントの許可を変えない（#428）
      if (!locked.memberIds.includes(userId)) {
        const acknowledged = input.agentsAcknowledged === true
        await admitMember(locked, userId, { acknowledged, actorId: userId, now: this.now() })
      }
      await locked.putWrap(qr.keyId, { userId, sealed: null, selfWrapped, memberProof })
      await locked.clearInvitesAndRequests(userId)
      return { groupId: locked.group.id }
    })
  }

  /** 使える QR のグループをロックして work を流す。使えない理由（ない・期限切れ・鍵が替わった・作った人）は区別しない */
  private async withUsableQr<T>(
    userId: string,
    lookupValue: string,
    lock: { keySets: readonly string[]; group: "update" | "share" },
    work: (locked: LockedInviteGroup, qr: QrInvite) => Promise<T>
  ): Promise<T> {
    const { repository } = this.deps
    const lookupHash = hashLookupValue(lookupValue)
    const groupId = await repository.findQrGroupId(lookupHash)
    const outcome =
      groupId &&
      (await repository.withInviteLock(groupId, lock, async (locked) => {
        const qr = await locked.findQr(lookupHash, this.now())
        if (!qr || !(await this.isUsable(locked, qr, userId))) throw new E2eeError(E2EE_ERRORS.groupQrInvalid)
        return work(locked, qr)
      }))
    if (!outcome) throw new E2eeError(E2EE_ERRORS.groupQrInvalid)
    return outcome.result
  }

  private async isUsable(locked: LockedInviteGroup, qr: QrInvite, userId: string): Promise<boolean> {
    if (locked.group.currentKeyId !== qr.keyId || locked.group.rotationNeededAt) return false
    if (!locked.memberIds.includes(qr.createdBy)) return false
    // 新しい人を入れられるのは、オーナーの QR だけ
    return locked.memberIds.includes(userId) || locked.isOwner(qr.createdBy)
  }
}
