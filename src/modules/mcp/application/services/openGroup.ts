import {
  encryptValue,
  importGroupValueKey,
  openChain,
  wipe,
  type GroupValueKey,
  type SealedText,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import { parseE1Envelope } from "@/shared/schemas/e2ee"
import type { McpGroupChain } from "../../domain/repositories/McpGroupReader"
import { GROUP_KEY_WAITING, GROUP_UNAVAILABLE } from "./groupRefusals"
import { decryptOrNull, type ScopeCipher } from "./personalData"
import type { McpToolRefusal } from "./tool"

/**
 * グループの鍵を開く（#428 の design の D5）。外部のエージェントの道で、グループの鍵の部品を使ってよいのは、
 * このファイルだけ（no-group-keys.test.ts）。使えると確かめたグループ（McpGroupReader・McpItemReader が返したもの）
 * だけを渡す。開いた鍵は、取り出せない形にして返す関数の中だけに置き、外の変数・DB・ログ・エラーに残さない
 */

/** 本人が、今の鍵を自分の鍵で包んで持っているか。持っていなければ、鍵を開く前に断れる */
export function holdsCurrentKey({ currentKeyId, chain }: McpGroupChain): boolean {
  return chain.some(({ keyId, selfWrapped }) => keyId === currentKeyId && selfWrapped !== null)
}

/**
 * 選んだ範囲で、鍵を開いてよいか。group は reader が使えると確かめて返したもので、なければ使えない。
 * 個人を選んだとき（groupId が null）は、group も null のときだけ通す
 */
export function refuseGroup(group: McpGroupChain | null, groupId: string | null): McpToolRefusal | null {
  if ((group?.groupId ?? null) !== groupId) return GROUP_UNAVAILABLE
  return group && !holdsCurrentKey(group) ? GROUP_KEY_WAITING : null
}

/** value を解くのに要る段だけにする（今の鍵から、value の鍵の版まで） */
function chainDownTo({ currentKeyId, chain }: McpGroupChain, value: SealedText): McpGroupChain["chain"] {
  const envelope = parseE1Envelope(value)
  const keyId = envelope?.scope === "group" ? envelope.keyId : currentKeyId
  const target = chain.find((link) => link.keyId === keyId) ?? chain.find((link) => link.keyId === currentKeyId)
  return chain.filter(({ version }) => target !== undefined && version >= target.version)
}

/**
 * 本人の包みから今の鍵を、鎖から前の版の鍵を開き、グループの値を解く・今の鍵で暗号化する関数を返す。今の鍵を開けなければ null。
 * 生の鍵は、返す前に 0 で埋める
 * @param own 本人のデータの鍵（withDataKey の中だけで使える）
 * @param only 解く値が 1 つに決まっていれば渡す。それに要る版だけを開く
 */
export async function openGroup(
  own: ValueKey,
  userId: string,
  group: McpGroupChain,
  only?: SealedText
): Promise<ScopeCipher | null> {
  if (!holdsCurrentKey(group)) return null
  const chain = only === undefined ? group.chain : chainDownTo(group, only)
  const opened = await openChain(own.key, userId, group.groupId, chain)
  const keys = new Map<string, GroupValueKey>()
  try {
    for (const key of opened) keys.set(key.keyId, await importGroupValueKey(key))
  } finally {
    wipe(opened)
  }
  const current = group.currentKeyId === null ? undefined : keys.get(group.currentKeyId)
  if (!current) return null
  return {
    async open(cell, value) {
      const envelope = parseE1Envelope(value)
      const key = envelope?.scope === "group" ? keys.get(envelope.keyId) : undefined
      return key ? decryptOrNull(key, cell, value) : null
    },
    seal: (cell, value) => encryptValue(current, cell, value),
  }
}
