import { E1_PREFIX, parseE1Envelope } from "@/shared/schemas/e2ee"
import type { CreateQrInput, JoinByQrInput } from "@/shared/schemas/groupInvites"
import {
  decryptValue,
  deriveGroupAccessValue,
  deriveQrLookupValue,
  E2eeCryptoError,
  formatQrInvite,
  generateQrSecret,
  hashSecretValue,
  importGroupValueKey,
  openQrWrap,
  wrapForQr,
  type Bytes,
  type GroupKeyRef,
  type IdentityKey,
  type ValueKey,
} from "../../domain/crypto"
import { UNREADABLE_TEXT } from "../../domain/encryptedColumns"
import { openChain, wipe } from "./groupChain"
import { ownHandover } from "./groupHandover"
import { GroupKeyWaitingError, type GroupKeyring } from "./groupKeyring"

/**
 * QR コードの招待の、端末の側（#300。design-invite.md の「QR コード」）。
 * グループの鍵（GK）と QR の秘密 S は、サーバーに送らず、エラーにも入れない
 */

/** 使えない QR。理由は区別しない */
export class QrUnusableError extends Error {
  constructor() {
    super("この QR コードは使えません。新しい QR コードを表示してもらってください")
    this.name = "QrUnusableError"
  }
}

export interface ShownQr {
  id: string
  /** QR コードにする文字列。S が入っているので、画面に出すほかに使わない */
  text: string
}

/** QR の招待を作る。サーバーには、照合の値のハッシュと、S から導いた鍵で包んだ GK だけを送る */
export async function createQrInvite(
  keyring: Pick<GroupKeyring, "withCurrentKey">,
  api: { createQr(input: CreateQrInput): Promise<{ id: string }> },
  groupId: string
): Promise<ShownQr> {
  const secret = generateQrSecret()
  try {
    const input = await keyring.withCurrentKey(groupId, async (key) => ({
      groupId,
      keyId: key.keyId,
      accessValue: await deriveGroupAccessValue(key),
      lookupHash: await hashSecretValue(await deriveQrLookupValue(secret)),
      wrapped: await wrapForQr(secret, key),
    }))
    if (!input) throw new GroupKeyWaitingError()
    const { id } = await api.createQr(input)
    return { id, text: formatQrInvite(secret) }
  } finally {
    secret.fill(0)
  }
}

/** サーバーが返す、読んだ QR の包み */
interface OpenedQr {
  groupId: string
  name: string
  keyId: string
  wrapped: string
  chain: { keyId: string; version: number; previousWrapped: string | null }[]
}

export interface ScannedGroup {
  groupId: string
  /** 解いたグループの名前。解けなければ「（読めない値）」 */
  name: string
  /** 参加する */
  join(): Promise<void>
}

/** グループの名前を解く。前の版の鍵で書かれていることもあるので、鎖をたどる */
async function readGroupName(
  { groupId, name, chain }: OpenedQr,
  current: GroupKeyRef,
  own: ValueKey,
  userId: string,
  selfWrapped: string
): Promise<string> {
  // 切り替えの途中は、まだ平文のこともある
  if (!name.startsWith(E1_PREFIX)) return name
  const envelope = parseE1Envelope(name)
  if (envelope?.scope !== "group") return UNREADABLE_TEXT
  const links = chain.map((link) => ({ ...link, selfWrapped: link.keyId === current.keyId ? selfWrapped : null }))
  const opened = await openChain(own.key, userId, groupId, links)
  try {
    const key = opened.find(({ keyId }) => keyId === envelope.keyId)
    if (!key) return UNREADABLE_TEXT
    return await decryptValue(await importGroupValueKey(key), { table: "groups", column: "name", rowId: groupId }, name)
  } catch (error) {
    if (error instanceof E2eeCryptoError) return UNREADABLE_TEXT
    throw error
  } finally {
    wipe(opened)
  }
}

/**
 * 読んだ QR の秘密で GK を解き、グループの名前と、参加する操作を返す。S で解けた鍵なので、そのまま信用できる
 * （design.md の「偽の鍵を受け取らない」の 3）。本人の鍵で包み直したものだけを残し、S と GK はここで消す
 */
export async function openScannedQr(
  api: { openQr(input: { lookupValue: string }): Promise<OpenedQr>; joinByQr(input: JoinByQrInput): Promise<unknown> },
  { userId, own, identity }: { userId: string; own: ValueKey; identity: IdentityKey },
  secret: Bytes
): Promise<ScannedGroup> {
  try {
    const lookupValue = await deriveQrLookupValue(secret)
    const qr = await api.openQr({ lookupValue })
    const current = qr.chain.find(({ keyId }) => keyId === qr.keyId)
    if (!current) throw new QrUnusableError()
    const ref = { groupId: qr.groupId, keyId: qr.keyId, version: current.version }
    const key = await openQrWrap(secret, ref, qr.wrapped)
    try {
      const { self } = await ownHandover(key, own, userId, identity)
      return {
        groupId: qr.groupId,
        name: await readGroupName(qr, ref, own, userId, self.selfWrapped),
        join: async () => void (await api.joinByQr({ lookupValue, identityProof: identity.proof, ...self })),
      }
    } finally {
      wipe([key])
    }
  } catch (error) {
    // サーバーが、S で解けない包みを返した
    if (error instanceof E2eeCryptoError) throw new QrUnusableError()
    throw error
  } finally {
    secret.fill(0)
  }
}
