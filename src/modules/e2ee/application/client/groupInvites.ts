import { serverErrorCode, trpcStatusOf } from "@/lib/trpcError"
import type { ApproveRequestInput, RequestJoinInput, RequestRekeyInput } from "@/shared/schemas/groupInvites"
import { confirmationNumber, deriveGroupAccessValue } from "../../domain/crypto"
import { isUsablePublicKey, sealForOthers, type Recipient } from "./groupHandover"
import { GroupKeyWaitingError, type GroupKeyring } from "./groupKeyring"

/** 暗号化したグループの、メールの招待と承認の、端末の側（#300。design-invite.md の「メールと承認」） */

/** 自分の公開鍵の登録がまだ（「グループの暗号化の準備をする」が要る） */
export class IdentityNotReadyError extends Error {
  constructor() {
    super("先に、グループの暗号化の準備をしてください")
    this.name = "IdentityNotReadyError"
  }
}

/**
 * 参加を申し込む。承認で届く鍵を受け取れるように、送る前に端末に記録する
 * @param agentsAcknowledged 外部のエージェントを使うグループだと、本人に見せたか（#428）。見せたときだけ印を送る
 */
export async function requestJoin(
  keyring: Pick<GroupKeyring, "openOwnIdentity" | "noteJoinRequest">,
  api: { requestJoin(input: RequestJoinInput): Promise<unknown> },
  inviteId: string,
  { agentsAcknowledged = false }: { agentsAcknowledged?: boolean } = {}
): Promise<void> {
  const identity = await keyring.openOwnIdentity()
  if (!identity) throw new IdentityNotReadyError()
  await keyring.noteJoinRequest(inviteId)
  await api.requestJoin({
    inviteId,
    identityProof: identity.proof,
    publicKey: identity.publicKey,
    ...(agentsAcknowledged ? { agentsAcknowledged } : {}),
  })
}

/** サーバーが受け付けずに断ったとわかる失敗か（回数の制限・ログイン切れなども含む） */
function isRefusal(error: unknown): boolean {
  if (serverErrorCode(error)?.startsWith("E2EE_")) return true
  // tRPC の形でない応答は、手前で止まったのか分からないので、断りとは数えない
  const status = trpcStatusOf(error)
  return status !== undefined && status >= 400 && status < 500
}

/** 鍵待ちのグループで、鍵の渡し直しを申し込む（design.md の D6）。承認で届く鍵を受け取れるように、送る前に端末に記録する */
export async function requestRekey(
  keyring: Pick<GroupKeyring, "openOwnIdentity" | "noteRekeyRequest" | "settleRekeyRequest">,
  api: { requestRekey(input: RequestRekeyInput): Promise<unknown> },
  groupId: string
): Promise<void> {
  const identity = await keyring.openOwnIdentity()
  if (!identity) throw new IdentityNotReadyError()
  await keyring.noteRekeyRequest(groupId, identity.publicKey)
  try {
    await api.requestRekey({ groupId, identityProof: identity.proof, publicKey: identity.publicKey })
  } catch (error) {
    // 応答がないか、サーバーの中の失敗なら、受け付けたか分からないので、記録を残す
    if (isRefusal(error)) await keyring.settleRekeyRequest(groupId, false)
    throw error
  }
  await keyring.settleRekeyRequest(groupId, true)
}

/** 申し込みに、公開鍵から作った確認番号を付ける（番号と公開鍵が別々に替わらないように）。使えない公開鍵なら null */
export function withConfirmationNumbers<T extends Recipient>(
  requests: readonly T[]
): Promise<(T & { confirmation: string | null })[]> {
  return Promise.all(
    requests.map(async (request) => {
      const { userId, publicKey } = request
      const isUsable = await isUsablePublicKey(publicKey)
      return { ...request, confirmation: isUsable ? await confirmationNumber(userId, publicKey) : null }
    })
  )
}

/** 承認する。画面で確かめた公開鍵で、今のグループの鍵を包んで送る */
export async function approveRequest(
  keyring: Pick<GroupKeyring, "withCurrentKey">,
  api: { approve(input: ApproveRequestInput): Promise<unknown> },
  groupId: string,
  { userId, publicKey }: Recipient
): Promise<void> {
  const input = await keyring.withCurrentKey(groupId, async (key) => {
    const [{ sealed, memberProof }] = await sealForOthers(key, [{ userId, publicKey }])
    const accessValue = await deriveGroupAccessValue(key)
    return { groupId, keyId: key.keyId, accessValue, userId, publicKey, sealed, memberProof }
  })
  if (!input) throw new GroupKeyWaitingError()
  await api.approve(input)
}
