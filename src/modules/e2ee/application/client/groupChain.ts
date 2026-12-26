import {
  connectsToHeldKey,
  openPreviousKey,
  openSealedGroupKey,
  wrapForSelf,
  type DataKey,
  type GroupKey,
  type IdentityKey,
  type PreviousKeyLink,
} from "../../domain/crypto"
import { newestFirst, openChain, tryOpen, wipe } from "../../domain/crypto/groupChain"
import type { GroupChainLink } from "../../domain/groupKeyCopy"

/** サーバーから届いたグループの鍵の鎖の、受け取り方（#300。design.md の D1）。通信も保存もしない */

/** サーバーが返す鎖の 1 段（本人の分） */
export interface ServerChainLink extends GroupChainLink {
  sealed: string | null
}

const idOf = ({ keyId, version }: { keyId: string; version: number }) => `${version}:${keyId}`

/** 届いた鍵から to の版まで下りる鎖（connectsToHeldKey に渡す形）。同じ版の段が複数あれば、開けるものを選ぶ */
async function linksBelow(chain: readonly GroupChainLink[], from: GroupKey, to: number): Promise<PreviousKeyLink[]> {
  const links: PreviousKeyLink[] = []
  const opened: GroupKey[] = []
  try {
    let key = from
    while (key.version > to) {
      const wrapped = chain.find((link) => idOf(link) === idOf(key))?.previousWrapped
      let previous: GroupKey | null = null
      for (const { keyId, version } of wrapped ? chain : []) {
        if (version !== key.version - 1) continue
        const above = key
        previous = await tryOpen(() => openPreviousKey(above, { keyId, wrapped: wrapped! }))
        if (!previous) continue
        links.push({ keyId, wrapped: wrapped! })
        opened.push(previous)
        break
      }
      if (!previous) break
      key = previous
    }
    return links
  } finally {
    wipe(opened)
  }
}

/**
 * サーバーの鎖を、手元の写しに足す。手元の段は消さない。
 * 本人の包みが両方にあって違うとき（作り直しで DK が替わったなど）は、今の DK で開けるほうを残す
 */
async function mergeChain(
  dataKey: DataKey,
  userId: string,
  groupId: string,
  local: readonly GroupChainLink[],
  server: readonly ServerChainLink[]
): Promise<GroupChainLink[]> {
  const merged = new Map(local.map((link) => [idOf(link), link]))
  for (const { keyId, version, previousWrapped, selfWrapped } of server) {
    const link = { keyId, version, previousWrapped, selfWrapped }
    const kept = merged.get(idOf(link))
    if (kept) {
      // 同じ鍵の鎖は変わらない。サーバーが違うものを返しても、手元の古い版を開けなくしない
      link.previousWrapped = kept.previousWrapped ?? previousWrapped
      if (kept.selfWrapped && kept.selfWrapped !== selfWrapped) {
        const [works] = selfWrapped ? await openChain(dataKey, userId, groupId, [{ ...link, previousWrapped: null }]) : []
        if (works) wipe([works])
        else link.selfWrapped = kept.selfWrapped
      }
    }
    merged.set(idOf(link), link)
  }
  return newestFirst([...merged.values()])
}

export interface ReceiveOptions {
  dataKey: DataKey
  userId: string
  groupId: string
  local: readonly GroupChainLink[]
  server: readonly ServerChainLink[]
  /**
   * 鍵を 1 つも持っていないときに、鎖でつながらないこの鍵を受け取ってよいか（design.md の「偽の鍵を受け取らない」の
   * 4 と 5。最初の切り替えの版 1 か、この端末から出した申し込みの承認）。publicKey は、解くのに使った自分の公開鍵
   */
  trustsFirstKey: (offer: { version: number; sealed: string; publicKey: string }) => boolean
  /** 自分の公開鍵の組（sealed を開くときだけ呼ぶ）。なければ null */
  identity: () => Promise<Pick<IdentityKey, "publicKey" | "privateKey"> | null>
}

/**
 * サーバーの鎖を受け取り、確かめられた鍵だけを本人の包みにして足す。
 * 公開鍵で包まれて届いた鍵は、だれでも作れるので、解けただけでは受け取らない。すでに持つ鍵に鎖で行き着くか、
 * trustsFirstKey が認めた最初の鍵のときだけ受け取る。返す鎖に足すのは開けた段だけ（開けない段は、次に状態を取るときにまた届く）。
 * held は、最後に開けた鍵の全部（呼んだ側が wipe で消す）
 */
export async function receiveChain(options: ReceiveOptions): Promise<{ chain: GroupChainLink[]; held: GroupKey[] }> {
  const { dataKey, userId, groupId, local, server, trustsFirstKey } = options
  let chain = await mergeChain(dataKey, userId, groupId, local, server)
  let held = await openChain(dataKey, userId, groupId, chain)
  for (const { keyId, version, sealed } of newestFirst(server).reverse()) {
    const newest = held.at(0)
    if (!sealed || (newest && version <= newest.version)) continue
    const identity = await options.identity()
    if (!identity) break
    const candidate = await tryOpen(() => openSealedGroupKey(identity, userId, { groupId, keyId, version }, sealed))
    if (!candidate) continue
    try {
      const isTrusted = newest
        ? await connectsToHeldKey(candidate, await linksBelow(chain, candidate, newest.version), newest)
        : trustsFirstKey({ version, sealed, publicKey: identity.publicKey })
      if (!isTrusted) continue
      const selfWrapped = await wrapForSelf(dataKey, userId, candidate)
      chain = chain.map((link) => (link.keyId === keyId && link.version === version ? { ...link, selfWrapped } : link))
    } finally {
      wipe([candidate])
    }
    wipe(held)
    held = await openChain(dataKey, userId, groupId, chain)
  }
  const kept = new Set([...local, ...held].map(idOf))
  return { chain: chain.filter((link) => kept.has(idOf(link))), held }
}
