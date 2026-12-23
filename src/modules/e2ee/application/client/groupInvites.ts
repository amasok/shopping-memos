import type { ApproveRequestInput, RequestJoinInput } from "@/shared/schemas/groupInvites"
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

/** 参加を申し込む。承認で届く鍵を受け取れるように、送る前に端末に記録する */
export async function requestJoin(
  keyring: Pick<GroupKeyring, "openOwnIdentity" | "noteJoinRequest">,
  api: { requestJoin(input: RequestJoinInput): Promise<unknown> },
  inviteId: string
): Promise<void> {
  const identity = await keyring.openOwnIdentity()
  if (!identity) throw new IdentityNotReadyError()
  await keyring.noteJoinRequest(inviteId)
  await api.requestJoin({ inviteId, identityProof: identity.proof, publicKey: identity.publicKey })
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
