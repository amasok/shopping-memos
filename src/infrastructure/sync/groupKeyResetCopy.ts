import type { OpeningGroupKeys } from "@/infrastructure/local/rowCipher"
import type { ShoppingMemosDB } from "@/lib/db"
import { openChain, wipe } from "@/modules/e2ee/application/client/groupChain"
import { openIdentity, type GroupKeyApi } from "@/modules/e2ee/application/client/groupKeyring"
import {
  deriveGroupAccessValue,
  fromBase64Url,
  generateDeviceCopyKey,
  importGroupValueKey,
  memberProof,
  openDeviceCopy,
  sealDeviceCopy,
  toBase64Url,
  wrapForSelf,
  type GroupKey,
  type GroupValueKey,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import type { GroupKeyResetCopy } from "@/modules/e2ee/domain/groupKeyCopy"
import { readGroupKeyCopies } from "@/modules/e2ee/infrastructure/groupKeyStore"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { RewrapAfterResetInput } from "@/shared/schemas/groupKeys"

/**
 * 個人のデータの作り直しで、グループの鍵を失わないための写し（#300。design.md の D6）
 *
 * 作り直すと DK が替わり、本人の包みもサーバーから消える。申し込んだ端末で鍵が開いている間に、グループの今の鍵を端末だけの鍵で
 * 包んで残し、新しい DK と公開鍵がそろったら包み直す。済んだとき・使えなくなったとき・申し込みが取り消されたときに消す。
 * 個人の行を書き戻すかどうかとは関係がないので、resetCopy.ts の写しとは別に置く
 *
 * どの関数も、同期のロックの中で呼ぶ（ロックは取らない）
 */

/** 写しの中身。generation は、写したときの個人の鍵の世代 */
interface SavedKey {
  groupId: string
  keyId: string
  version: number
  raw: string
  generation: number
}

const toGroupKey = ({ groupId, keyId, version, raw }: SavedKey): GroupKey => ({
  groupId,
  keyId,
  version,
  raw: fromBase64Url(raw),
})

/** もうないグループの鍵を写しから開く（個人の行に残った `e1.g` を解くため） */
export async function openGoneGroupKeys(
  db: ShoppingMemosDB,
  userId: string,
  key: ValueKey
): Promise<OpeningGroupKeys> {
  const values = new Map<string, GroupValueKey>()
  for (const { groupId, isMember, chain } of (await readGroupKeyCopies(db)).groups) {
    if (isMember) continue
    const opened = await openChain(key.key, userId, groupId, chain)
    try {
      for (const groupKey of opened) values.set(groupKey.keyId, await importGroupValueKey(groupKey))
    } finally {
      wipe(opened)
    }
  }
  return { isReady: () => true, keyOf: () => null, goneKey: (keyId) => values.get(keyId) ?? null }
}

export async function readGroupKeyResetCopy(db: ShoppingMemosDB): Promise<GroupKeyResetCopy | null> {
  const record = await db.keyStore.get("groupKeyResetCopy")
  return record?.id === "groupKeyResetCopy" ? record : null
}

/** 写しの中身。壊れていて解けなければ、ないものとする */
async function openSaved(userId: string, copy: GroupKeyResetCopy | null): Promise<SavedKey[]> {
  if (!copy) return []
  try {
    return JSON.parse(await openDeviceCopy(copy.key, userId, copy.sealed)) as SavedKey[]
  } catch {
    return []
  }
}

/** 読んだときのままなら、中身を替える（空なら消す）。替えられたら true */
async function replaceSaved(
  db: ShoppingMemosDB,
  userId: string,
  before: GroupKeyResetCopy | null,
  saved: readonly SavedKey[],
  createdAt: Date = before?.createdAt ?? new Date()
): Promise<boolean> {
  let next: GroupKeyResetCopy | null = null
  if (saved.length > 0) {
    const key = await generateDeviceCopyKey()
    next = {
      generation: Math.max(...saved.map(({ generation }) => generation)),
      createdAt,
      revision: crypto.randomUUID(),
      key,
      sealed: await sealDeviceCopy(key, userId, JSON.stringify(saved)),
    }
  }
  return db.transaction("rw", db.keyStore, async () => {
    if ((await readGroupKeyResetCopy(db))?.revision !== before?.revision) return false
    if (next) await db.keyStore.put({ ...next, id: "groupKeyResetCopy" })
    else await db.keyStore.delete("groupKeyResetCopy")
    return true
  })
}

/**
 * メンバーのグループの、開ける中で一番新しい鍵を写す。写せなかったグループの前の写しは残す。
 * requesting は、これから作り直しを申し込むとき
 */
export async function saveGroupKeyResetCopy(
  db: ShoppingMemosDB,
  userId: string,
  key: ValueKey,
  requesting = false
): Promise<void> {
  for (;;) {
    const before = await readGroupKeyResetCopy(db)
    const previous = await openSaved(userId, before)
    const current: SavedKey[] = []
    for (const { groupId, isMember, chain } of (await readGroupKeyCopies(db)).groups) {
      if (!isMember) continue
      const opened = await openChain(key.key, userId, groupId, chain)
      const newest = opened.at(0)
      if (newest) {
        const { keyId, version, raw } = newest
        current.push({ groupId, keyId, version, raw: toBase64Url(raw), generation: key.version })
      }
      wipe(opened)
    }
    const kept = previous.filter(({ groupId }) => !current.some((saved) => saved.groupId === groupId))
    const next = [...kept, ...current]
    const isSame = JSON.stringify(next) === JSON.stringify(previous)
    if (isSame && (!requesting || next.length === 0)) return
    if (await replaceSaved(db, userId, before, next, requesting ? new Date() : undefined)) return
  }
}

/** 申し込みが取り消された。その世代で写した鍵は、アカウントの鍵で開けるままなので消す */
export async function discardGroupKeyResetCopy(db: ShoppingMemosDB, userId: string, generation: number): Promise<void> {
  for (;;) {
    const before = await readGroupKeyResetCopy(db)
    if (before?.generation !== generation) return
    const older = (await openSaved(userId, before)).filter((saved) => saved.generation < generation)
    if (await replaceSaved(db, userId, before, older)) return
  }
}

export interface RewrapApi extends Pick<GroupKeyApi, "listMyWraps"> {
  rewrapAfterReset(input: Omit<RewrapAfterResetInput, "expectedUserId">): Promise<unknown>
}

/** 送り直しても通らない断り（抜けた・消えた、鍵が入れ替わった）。鍵は渡し直してもらう */
const isFinal = (error: unknown) =>
  error instanceof Error &&
  ([E2EE_ERRORS.groupNotMember, E2EE_ERRORS.groupKeyOutdated, E2EE_ERRORS.groupAccessInvalid] as string[]).includes(
    error.message
  )

/**
 * 作り直しの後、写したグループの鍵を新しい DK で包み直してサーバーに置く。公開鍵の登録がまだなら、次の同期に任せる。
 * 1 つのグループの失敗でほかを止めず、置けなかった分は写しに残す。最後に、最初の失敗を投げる
 */
export async function rewrapGroupKeys(
  db: ShoppingMemosDB,
  userId: string,
  key: ValueKey,
  api: RewrapApi
): Promise<void> {
  const before = await readGroupKeyResetCopy(db)
  if (!before) return
  const saved = await openSaved(userId, before)
  const waiting = saved.filter(({ generation }) => generation < key.version)
  if (waiting.length === 0) {
    if (saved.length === 0) await replaceSaved(db, userId, before, [])
    return
  }
  const { identity } = await api.listMyWraps()
  if (!identity || !(await openIdentity(key, userId, identity))) return
  const { publicKey } = identity
  const done = new Set<SavedKey>()
  const failures: unknown[] = []
  for (const entry of waiting) {
    const groupKey = toGroupKey(entry)
    try {
      await api.rewrapAfterReset({
        groupId: entry.groupId,
        keyId: entry.keyId,
        accessValue: await deriveGroupAccessValue(groupKey),
        publicKey,
        selfWrapped: await wrapForSelf(key.key, userId, groupKey),
        memberProof: await memberProof(groupKey, userId, publicKey),
      })
      done.add(entry)
    } catch (error) {
      if (isFinal(error)) done.add(entry)
      else failures.push(error)
    } finally {
      wipe([groupKey])
    }
  }
  if (done.size > 0) {
    await replaceSaved(
      db,
      userId,
      before,
      saved.filter((entry) => !done.has(entry))
    )
  }
  if (failures.length > 0) throw failures[0]
}
