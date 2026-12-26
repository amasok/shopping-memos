import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type {
  ApproveRequestInput,
  GroupInviteMailResult,
  RequestJoinInput,
  RequestRekeyInput,
} from "@/shared/schemas/groupInvites"
import { EMAIL_INVITE_TTL_MS, MAX_ACTIVE_INVITES } from "../../domain/groupInvite"
import type {
  ApprovableRequest,
  EmailInviteView,
  GroupInviteRepository,
  InviteLockOptions,
  LockedInviteGroup,
  ReceivedInviteView,
} from "../../domain/repositories/GroupInviteRepository"
import { admitMember } from "./GroupAgentsService"
import { requireGroupAccess, requireIdentityProof } from "./groupKeyGuards"
import { E2eeError } from "./keySetGuards"

/** 招待のメールを、回数の上限を確かめてから送る。投げない */
export type SendInviteMail = (input: {
  inviterId: string
  /** 正規化した宛先 */
  to: string
  ip: string
}) => Promise<GroupInviteMailResult>

export interface GroupInviteServiceDeps {
  repository: GroupInviteRepository
  sendMail: SendInviteMail
  /** 正規化したアドレスの HMAC（users.email_hash と同じ作り方） */
  hashEmail: (email: string) => string
  now?: () => Date
}

/** 申し込む人の公開鍵が、今の登録と同じで、その秘密鍵を持つことを確かめる */
async function requireApplicant(
  locked: LockedInviteGroup,
  userId: string,
  { identityProof, publicKey }: { identityProof: string; publicKey: string }
): Promise<void> {
  const identity = requireIdentityProof((await locked.identities([userId])).get(userId), identityProof)
  if (identity.publicKey !== publicKey) throw new E2eeError(E2EE_ERRORS.identityChanged)
}

/** メールの招待と、参加・渡し直しの申し込み（#300。design-invite.md）。userId はログイン中の本人のもの */
export class GroupInviteService {
  private readonly now: () => Date

  constructor(private readonly deps: GroupInviteServiceDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  /** 招待を作り（あれば期限を延ばし）、メールを送る。応答は、相手が登録済みか・宛先の上限に当たったかで変えない */
  async invite(
    userId: string,
    { groupId, email }: { groupId: string; email: string },
    ip: string
  ): Promise<{ id: string; expiresAt: Date; mail: GroupInviteMailResult }> {
    const emailHash = this.deps.hashEmail(email)
    const invite = await this.withMember(userId, groupId, { group: "update" }, async (locked) => {
      if (!(await locked.isOwner(userId))) throw new E2eeError(E2EE_ERRORS.groupNotOwner)
      if (!locked.group.encryptionStartedAt) throw new E2eeError(E2EE_ERRORS.groupNotStarted)
      if (await locked.hasMemberWithEmail(emailHash)) throw new E2eeError(E2EE_ERRORS.groupAlreadyMember)
      const now = this.now()
      if ((await locked.countOtherInvites(emailHash, now)) >= MAX_ACTIVE_INVITES) {
        throw new E2eeError(E2EE_ERRORS.groupInviteLimit)
      }
      const expiresAt = new Date(now.getTime() + EMAIL_INVITE_TTL_MS)
      await locked.addInviteNotice(emailHash, now)
      const { id } = await locked.saveInvite({ email, emailHash, createdBy: userId, expiresAt })
      return { id, expiresAt }
    })
    return { ...invite, mail: await this.deps.sendMail({ inviterId: userId, to: email, ip }) }
  }

  async list(userId: string, groupId: string): Promise<EmailInviteView[]> {
    const invites = await this.deps.repository.listInvites(userId, groupId, this.now())
    if (!invites) throw new E2eeError(E2EE_ERRORS.groupNotOwner)
    return invites
  }

  /** 招待と、対になる参加の申し込みを消す。もうなければ何もしない */
  cancel(userId: string, { groupId, inviteId }: { groupId: string; inviteId: string }): Promise<void> {
    return this.withMember(userId, groupId, { group: "update" }, async (locked) => {
      if (!(await locked.isOwner(userId))) throw new E2eeError(E2EE_ERRORS.groupNotOwner)
      const now = this.now()
      const requesterId = await locked.findJoinRequesterByInvite(inviteId, now)
      if (requesterId) await locked.addNotice([requesterId], { kind: "join_declined" }, now)
      await locked.deleteInvite(inviteId)
    })
  }

  /** 自分のアドレスあての招待。グループの名前と ID は返さない */
  listReceived(userId: string): Promise<ReceivedInviteView[]> {
    return this.deps.repository.listReceivedInvites(userId, this.now())
  }

  /** 参加を申し込む。まだメンバーにはならない */
  requestJoin(userId: string, input: RequestJoinInput): Promise<void> {
    return this.withReceivedInvite(userId, input.inviteId, [userId], async (locked) => {
      if (locked.memberIds.includes(userId)) throw new E2eeError(E2EE_ERRORS.groupAlreadyMember)
      const requestedAt = this.now()
      if (!locked.group.encryptionStartedAt || !(await locked.isInvited(input.inviteId, userId, requestedAt))) {
        throw new E2eeError(E2EE_ERRORS.groupInviteInvalid)
      }
      await requireApplicant(locked, userId, input)
      const approverIds: string[] = []
      for (const id of await locked.keyHolderIds()) if (await locked.isOwner(id)) approverIds.push(id)
      await locked.addNotice(approverIds, { kind: "join_requested", groupId: locked.group.id }, requestedAt)
      await locked.saveRequest({
        userId,
        kind: "join",
        publicKey: input.publicKey,
        requestedAt,
        // オフのときに付いた印は、後でオンになっても許可にしない
        agentsAcknowledged: input.agentsAcknowledged === true && (await locked.agents()).requestedAt !== null,
      })
    })
  }

  /** 招待された本人が断る。招待と申し込みを消す */
  decline(userId: string, inviteId: string): Promise<void> {
    return this.withReceivedInvite(userId, inviteId, [], async (locked) => {
      if (!(await locked.isInvited(inviteId, userId, this.now()))) {
        throw new E2eeError(E2EE_ERRORS.groupInviteInvalid)
      }
      await locked.deleteInvite(inviteId)
    })
  }

  /** 鍵をなくしたメンバーが、鍵の渡し直しを申し込む */
  requestRekey(userId: string, input: RequestRekeyInput): Promise<void> {
    return this.withMember(userId, input.groupId, { keySets: [userId], group: "update" }, async (locked) => {
      if (!locked.group.encryptionStartedAt) throw new E2eeError(E2EE_ERRORS.groupNotStarted)
      await requireApplicant(locked, userId, input)
      const requestedAt = this.now()
      const approverIds = (await locked.keyHolderIds()).filter((id) => id !== userId)
      await locked.addNotice(approverIds, { kind: "rekey_requested", groupId: locked.group.id }, requestedAt)
      await locked.saveRequest({
        userId,
        kind: "rekey",
        publicKey: input.publicKey,
        requestedAt,
        agentsAcknowledged: false,
      })
    })
  }

  /** 自分が承認できる申し込み。承認できる人でなければ空 */
  listRequests(userId: string, groupId: string): Promise<ApprovableRequest[]> {
    return this.deps.repository.listApprovableRequests(userId, groupId, this.now())
  }

  /**
   * 承認し、申し込みの公開鍵で包んだ今の鍵を渡す。参加なら、同じトランザクションでメンバーに加える。
   * 申し込みの公開鍵・承認する人が見た公開鍵・今の登録の 3 つが同じときだけ当てる（作り直した人に、開けない包みを入れない）
   */
  approve(userId: string, input: ApproveRequestInput): Promise<void> {
    const { keyId, userId: applicantId, publicKey, sealed, memberProof } = input
    return this.withMember(userId, input.groupId, { keySets: [applicantId], group: "update" }, async (locked) => {
      await requireGroupAccess(locked, input)
      if (locked.group.rotationNeededAt) throw new E2eeError(E2EE_ERRORS.groupKeyOutdated)
      const now = this.now()
      const request = await locked.findApprovable(userId, applicantId, now)
      if (!request) throw new E2eeError(E2EE_ERRORS.groupRequestNotFound)
      const identity = (await locked.identities([applicantId])).get(applicantId)
      if (request.publicKey !== publicKey || identity?.publicKey !== publicKey) {
        throw new E2eeError(E2EE_ERRORS.identityChanged)
      }
      if (request.kind === "join") {
        await locked.addNotice([applicantId], { kind: "join_approved", groupId: locked.group.id }, now)
        await admitMember(locked, applicantId, { acknowledged: request.agentsAcknowledged, actorId: userId, now })
      }
      await locked.putWrap(keyId, { userId: applicantId, sealed, selfWrapped: null, memberProof })
      await locked.clearInvitesAndRequests(applicantId)
    })
  }

  /** 断る。参加なら招待も消す。渡し直しは申し込みだけを取り下げる（すぐ申し込み直せる） */
  reject(userId: string, { groupId, userId: applicantId }: { groupId: string; userId: string }): Promise<void> {
    return this.withMember(userId, groupId, { group: "update" }, async (locked) => {
      const now = this.now()
      const request = await locked.findApprovable(userId, applicantId, now)
      if (!request) throw new E2eeError(E2EE_ERRORS.groupRequestNotFound)
      if (request.kind === "rekey") return locked.deleteRequest(applicantId)
      await locked.addNotice([applicantId], { kind: "join_declined" }, now)
      await locked.clearInvitesAndRequests(applicantId)
    })
  }

  /** グループがないか、メンバーでなければ、区別せずに断る */
  private async withMember<T>(
    userId: string,
    groupId: string,
    options: Omit<InviteLockOptions, "member">,
    work: (locked: LockedInviteGroup) => Promise<T>
  ): Promise<T> {
    const outcome = await this.deps.repository.withInviteLock(groupId, { ...options, member: userId }, work)
    if (!outcome) throw new E2eeError(E2EE_ERRORS.groupNotMember)
    return outcome.result
  }

  /** 自分あての招待のグループをロックする。ない・ほかの人あてのものは、区別せずに断る */
  private async withReceivedInvite(
    userId: string,
    inviteId: string,
    keySets: readonly string[],
    work: (locked: LockedInviteGroup) => Promise<void>
  ): Promise<void> {
    const { repository } = this.deps
    const groupId = await repository.findInviteGroupId(inviteId, userId)
    const outcome = groupId ? await repository.withInviteLock(groupId, { keySets, group: "update" }, work) : null
    if (!outcome) throw new E2eeError(E2EE_ERRORS.groupInviteInvalid)
  }
}
