import { wipe } from "@/modules/e2ee/application/client/groupChain"
import {
  assertSameKey,
  codeOf,
  ownHandover,
  sealForOthers,
  type GroupMembersState,
  type Recipient,
} from "@/modules/e2ee/application/client/groupHandover"
import type { GroupKeyring } from "@/modules/e2ee/application/client/groupKeyring"
import {
  deriveGroupAccessValue,
  E2eeCryptoError,
  generateGroupKey,
  importPublicKey,
  openPreviousKey,
  verifyMemberProof,
  wrapPreviousKey,
  type GroupKey,
} from "@/modules/e2ee/domain/crypto"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { RotateGroupKeyInput } from "@/shared/schemas/groupKeys"

/**
 * メンバーが抜けた後の、グループの鍵の入れ替え（#300。design.md の D5）。同期の push の前に、鍵を持つメンバーの端末でする。
 * 済むまで、サーバーはグループへの書き込みを断る。前のデータは古い鍵のままで、鎖をたどって読む
 */

export interface GroupRotationApi {
  getState(input: { groupId: string }): Promise<GroupMembersState>
  rotate(input: Omit<RotateGroupKeyInput, "expectedUserId">): Promise<unknown>
}

/** メンバーか公開鍵が替わって断られたとき、読み直してやり直す回数 */
const MAX_TRIES = 3

/** 包める公開鍵か（形の違うものがあっても、ほかの人の入れ替えを止めない） */
async function isUsablePublicKey(publicKey: string): Promise<boolean> {
  try {
    await importPublicKey(publicKey)
    return true
  } catch (error) {
    if (error instanceof E2eeCryptoError) return false
    throw error
  }
}

/**
 * 今の鍵の包みのあるメンバーを、新しい鍵を渡す人と、除く人に分ける。公開鍵の証しは、今の鍵を持つ人だけが作れるので、
 * 合わなければ、サーバーが公開鍵をすり替えたかもしれない。その人は鍵待ちにする
 */
async function sortMembers(
  current: GroupKey,
  userId: string,
  members: GroupMembersState["members"]
): Promise<{ others: Recipient[]; excluded: string[] }> {
  const others: Recipient[] = []
  const excluded: string[] = []
  for (const member of members) {
    if (member.userId === userId || !member.hasWrap) continue
    const { publicKey, memberProof } = member
    const isProven =
      publicKey !== null &&
      memberProof !== null &&
      (await verifyMemberProof(current, member.userId, publicKey, memberProof)) &&
      (await isUsablePublicKey(publicKey))
    if (isProven) others.push({ userId: member.userId, publicKey })
    else excluded.push(member.userId)
  }
  return { others, excluded }
}

export function createGroupRotation(params: {
  userId: string
  api: GroupRotationApi
  keyring: Pick<GroupKeyring, "memberGroups" | "openOwnIdentity" | "withCurrentKey" | "refresh" | "getView">
}) {
  const { userId, api, keyring } = params

  /** 1 回試す。もうすることがなければ true、読み直してやり直すなら false */
  async function tryRotate(groupId: string): Promise<boolean> {
    const state = await api.getState({ groupId })
    // ほかの端末が先に入れ替えた。refresh で新しい鍵を受け取る
    if (!state.rotationNeeded || state.currentKeyId !== keyring.getView().currentKeyId(groupId)) return true
    const identity = await keyring.openOwnIdentity()
    // 公開鍵を登録していないと、自分の証しを作れない。ほかのメンバーの端末に任せる
    if (!identity) return true
    const isDone = await keyring.withCurrentKey(groupId, async (current, own) => {
      const next = generateGroupKey(groupId, current.version + 1)
      try {
        const { others, excluded } = await sortMembers(current, userId, state.members)
        const previousWrapped = await wrapPreviousKey(next, current)
        assertSameKey(await openPreviousKey(next, { keyId: current.keyId, wrapped: previousWrapped }), current)
        await api.rotate({
          groupId,
          keyId: current.keyId,
          accessValue: await deriveGroupAccessValue(current),
          newKeyId: next.keyId,
          version: next.version,
          previousWrapped,
          ...(await ownHandover(next, own, userId, identity)),
          others: await sealForOthers(next, others),
          excluded,
        })
        return true
      } catch (error) {
        const code = codeOf(error)
        if (code === E2EE_ERRORS.groupMembersChanged) return false
        // 負けた（先に入った鍵を受け取る）・自分も外された（次の pull で分かる）
        if (code === E2EE_ERRORS.groupKeyOutdated || code === E2EE_ERRORS.groupNotMember) return true
        throw error
      } finally {
        wipe([next])
      }
    })
    return isDone !== false
  }

  /**
   * 入れ替えを待っているグループの鍵を入れ替え、新しい鍵を受け取る。待っているグループがなければ通信しない。
   * 1 つのグループの失敗でほかを止めず、最後に、最初の失敗を投げる
   */
  return async function rotateGroups(shouldStop: () => boolean): Promise<void> {
    const failures: unknown[] = []
    for (const { groupId, rotationNeeded } of keyring.memberGroups()) {
      if (shouldStop()) return
      if (!rotationNeeded || !keyring.getView().currentKey(groupId)) continue
      try {
        for (let tries = 0; tries < MAX_TRIES && !shouldStop(); tries++) if (await tryRotate(groupId)) break
        await keyring.refresh([groupId])
      } catch (error) {
        if (codeOf(error) !== E2EE_ERRORS.groupNotMember) failures.push(error)
      }
    }
    if (failures.length > 0) throw failures[0]
  }
}
