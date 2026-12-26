import { serverErrorCode } from "@/lib/trpcError"
import type { DeviceKeys } from "@/modules/e2ee/application/client/deviceKeys"
import { MigrationStalledError } from "@/modules/e2ee/application/client/e2eeSession"
import { wipe } from "@/modules/e2ee/application/client/groupChain"
import {
  isUsablePublicKey,
  ownHandover,
  sealForOthers,
  type GroupMembersState,
  type Recipient,
} from "@/modules/e2ee/application/client/groupHandover"
import type { GroupKeyring } from "@/modules/e2ee/application/client/groupKeyring"
import {
  decryptValue,
  deriveGroupAccessValue,
  encryptValue,
  generateGroupKey,
  type GroupValueKey,
} from "@/modules/e2ee/domain/crypto"
import { E2EE_COLUMNS, type E2eeCell, type E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import { E2EE_ERRORS, E2EE_MIGRATION_BATCH } from "@/shared/schemas/e2ee"
import type { GroupAccess, GroupReencryptRow, StartGroupEncryptionInput } from "@/shared/schemas/groupKeys"

/**
 * 今ある平文のグループの切り替え（#300。design-migration.md の「進め方」）。同期の最後に、鍵の開いているメンバーの端末でする。
 *
 * 1. startGroups: 全員の準備がそろい、スイッチが on なら、鍵を作って全員に渡す
 * 2. 端末の行とキューの平文を書き換える（personalValues.ts の sealGroupRows と groupQueue.ts の sealGroupQueue）
 * 3. finishGroups: サーバーに残った平文を暗号化し直し、0 件になったら切り替え済みにする
 *
 * どこで止まっても、次の同期で、どのメンバーの端末からでも続く
 */

interface PlaintextRow {
  table: E2eeTable
  id: string
  updatedAt: string
  values: Record<string, string>
}

type Access = Omit<GroupAccess, "expectedUserId">

export interface GroupMigrationApi {
  getState(input: { groupId: string }): Promise<GroupMembersState>
  start(input: Omit<StartGroupEncryptionInput, "expectedUserId">): Promise<unknown>
  pendingRows(input: Access & { limit: number }): Promise<{ rows: PlaintextRow[] }>
  reencrypt(input: Access & { rows: GroupReencryptRow[] }): Promise<{ updated: number; skipped: number }>
  complete(input: Access): Promise<unknown>
}

/** 始められなかったグループを、もう一度サーバーに尋ねるまでの長さ（同期のたびに尋ねない） */
export const START_RECHECK_MS = 10 * 60_000
/** 自分の準備だけがまだのとき（公開鍵の登録は、鍵を開いた直後に裏で進む） */
const OWN_RECHECK_MS = 60_000

/** 続けて 1 行も進まなかったら打ち切る回数 */
const MAX_IDLE_ROUNDS = 3

/** 1 回の同期で、1 つのグループに回る上限。サーバーが「進んだ」と答え続けても、同期を終わらせる（残りは次の同期で続ける） */
export const MAX_FINISH_ROUNDS = 200

/** もう一度状態を見てから決め直せばよい断り */
const START_LATER = new Set<string | null>([
  E2EE_ERRORS.groupNotReady,
  E2EE_ERRORS.groupMembersChanged,
  E2EE_ERRORS.identityMissing,
  E2EE_ERRORS.identityChanged,
  E2EE_ERRORS.identityProofInvalid,
])

/** 鍵が替わった・入れ替えを待っている・抜けた。状態を取り直して、続きは次の同期でする */
const FINISH_LATER = new Set<string | null>([
  E2EE_ERRORS.groupKeyOutdated,
  E2EE_ERRORS.groupAccessInvalid,
  E2EE_ERRORS.groupNotMember,
])

/** 行の平文をグループの鍵で包む。送る前に解いて、元の値に戻ることを確かめる */
async function sealRow(key: GroupValueKey, { table, id, updatedAt, values }: PlaintextRow): Promise<GroupReencryptRow> {
  const sealed: Record<string, string> = {}
  for (const column of E2EE_COLUMNS[table]) {
    const value = values[column]
    if (typeof value !== "string") continue
    const cell = { table, column, rowId: id } as E2eeCell
    // `e1.` に見える文字列も、サーバーが平文だと数えたものはそのまま包む（包まないと、いつまでも残る）
    sealed[column] = await encryptValue(key, cell, value)
    if ((await decryptValue(key, cell, sealed[column])) !== value) throw new MigrationStalledError()
  }
  return { table, id, baseUpdatedAt: updatedAt, values: sealed } as GroupReencryptRow
}

export function createGroupMigration(params: {
  userId: string
  api: GroupMigrationApi
  keys: Pick<DeviceKeys, "currentKey">
  keyring: Pick<GroupKeyring, "memberGroups" | "openOwnIdentity" | "withCurrentKey" | "refresh" | "getView">
  now?: () => number
}) {
  const { userId, api, keys, keyring, now = () => Date.now() } = params
  /** グループの ID → 次に尋ねてよい時刻 */
  const retryAt = new Map<string, number>()
  /** スイッチが off だった。どのグループも同じ答えなので、まとめて待つ */
  let offUntil = 0

  const wait = (groupId: string, ms = START_RECHECK_MS) => void retryAt.set(groupId, now() + ms)

  async function start(groupId: string): Promise<void> {
    const { state, startAllowed, members } = await api.getState({ groupId })
    if (state !== "plain") return keyring.refresh([groupId])
    if (!startAllowed) {
      offUntil = now() + START_RECHECK_MS
      return
    }
    const others: Recipient[] = []
    let isOwnReady = false
    for (const { userId: memberId, publicKey, ready } of members) {
      if (memberId === userId) isOwnReady = ready
      else if (ready && publicKey && (await isUsablePublicKey(publicKey))) others.push({ userId: memberId, publicKey })
      else return wait(groupId)
    }
    const identity = isOwnReady ? await keyring.openOwnIdentity() : null
    if (!identity) return wait(groupId, OWN_RECHECK_MS)
    const own = keys.currentKey(userId)
    if (!own) return
    const key = generateGroupKey(groupId, 1)
    try {
      const input = {
        groupId,
        identityProof: identity.proof,
        keyId: key.keyId,
        ...(await ownHandover(key, own, userId, identity)),
        others: await sealForOthers(key, others),
      }
      // 作っている間に鍵が閉じたか、作り直しで替わった
      if (keys.currentKey(userId)?.key !== own.key) return
      await api.start(input)
    } catch (error) {
      const code = serverErrorCode(error)
      if (code === E2EE_ERRORS.groupEncryptionOff) {
        offUntil = now() + START_RECHECK_MS
        return
      }
      if (START_LATER.has(code)) return wait(groupId, OWN_RECHECK_MS)
      if (code === E2EE_ERRORS.groupNotMember) return
      // 負けた端末は、先に入った鍵を受け取って続ける
      if (code !== E2EE_ERRORS.groupAlreadyStarted) throw error
    } finally {
      wipe([key])
    }
    await keyring.refresh([groupId])
  }

  /** 今の鍵と、それを持つことの証し。鍵を使えない・入れ替えを待っているなら null */
  async function currentAccess(groupId: string): Promise<{ key: GroupValueKey; access: Access } | null> {
    if (keyring.getView().isRotating(groupId)) return null
    const access = await keyring.withCurrentKey(groupId, async (current) => ({
      groupId,
      keyId: current.keyId,
      accessValue: await deriveGroupAccessValue(current),
    }))
    const key = keyring.getView().currentKey(groupId)
    return access && key?.keyId === access.keyId ? { key, access } : null
  }

  /** 平文の行がなくなるまで続け、切り替え済みになったら true。止められたか、鍵を使えないか、回る上限に達したら false */
  async function finish(groupId: string, shouldStop: () => boolean): Promise<boolean> {
    let idle = 0
    let seen = ""
    for (let round = 0; round < MAX_FINISH_ROUNDS; round += 1) {
      const current = shouldStop() ? null : await currentAccess(groupId)
      if (!current) return false
      const { key, access } = current
      const { rows } = await api.pendingRows({ ...access, limit: E2EE_MIGRATION_BATCH })
      if (shouldStop() || !keyring.getView().currentKey(groupId)) return false
      if (rows.length === 0) {
        try {
          await api.complete(access)
          return true
        } catch (error) {
          // 数える間に、平文の行が増えた
          if (serverErrorCode(error) !== E2EE_ERRORS.migrationIncomplete) throw error
          idle += 1
        }
      } else {
        const { updated } = await api.reencrypt({ ...access, rows: await Promise.all(rows.map((row) => sealRow(key, row))) })
        // ほかの端末が同時に進めていると、1 行も書けなくても、残りの行は変わっていく
        const signature = JSON.stringify(rows.map(({ table, id, updatedAt }) => [table, id, updatedAt]))
        idle = updated > 0 || signature !== seen ? 0 : idle + 1
        seen = signature
      }
      if (idle >= MAX_IDLE_ROUNDS) throw new MigrationStalledError()
    }
    return false
  }

  /** 1 つのグループの失敗でほかを止めず、最後に、最初の失敗を投げる */
  async function forEachGroup(
    groups: readonly { groupId: string }[],
    shouldStop: () => boolean,
    work: (groupId: string) => Promise<void>
  ): Promise<void> {
    const failures: unknown[] = []
    for (const { groupId } of groups) {
      if (shouldStop()) break
      await work(groupId).catch((error) => void failures.push(error))
    }
    if (failures.length > 0) throw failures[0]
  }

  return {
    /** 準備のそろった平文のグループの切り替えを始める。呼ぶのは、個人のデータの移行が済んだ利用者だけ */
    startGroups(shouldStop: () => boolean): Promise<void> {
      const plain = keyring.memberGroups().filter(({ state, plainSynced }) => state === "plain" && plainSynced)
      return forEachGroup(plain, shouldStop, async (groupId) => {
        if (!keyring.getView().isReady() || now() < offUntil || now() < (retryAt.get(groupId) ?? 0)) return
        await start(groupId)
      })
    },

    /**
     * 切り替え中のグループの、サーバーに残った平文を暗号化し直す。onCompleted は、切り替え済みになったグループがあるときに、
     * それを覚える前に呼ぶ（端末に写したグループの名前を、暗号化した値に取り直すため）
     */
    finishGroups(shouldStop: () => boolean, onCompleted: () => Promise<void>): Promise<void> {
      const switching = keyring.memberGroups().filter(({ state }) => state === "switching")
      return forEachGroup(switching, shouldStop, async (groupId) => {
        try {
          if (!(await finish(groupId, shouldStop))) return
          await onCompleted()
        } catch (error) {
          if (!FINISH_LATER.has(serverErrorCode(error))) throw error
        }
        await keyring.refresh([groupId])
      })
    },
  }
}

export type GroupMigration = ReturnType<typeof createGroupMigration>
