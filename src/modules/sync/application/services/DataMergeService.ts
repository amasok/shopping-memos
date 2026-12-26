import { and, eq, sql } from "drizzle-orm"
import { db } from "@/infrastructure/db/drizzle/client"
import { DepartedUserError, describeDbError, formatDbErrorKind, type DbErrorKind } from "@/infrastructure/db/errors"
import { areTagsInScope } from "@/modules/catalog/application/services/ownership"
import { canAccessScope, type DbExecutor } from "@/infrastructure/db/ownership"
import { createdFieldTimes, notDeleted, touchFields } from "@/infrastructure/db/syncColumns"
import { findEntityScope, findListScope } from "@/modules/sync/infrastructure/entityAccess"
import {
  OLDEST_SYNC_PROTOCOL_VERSION,
  type MergeData,
  type MergeEntityName,
  type SyncPushEntity,
} from "@/shared/schemas/sync"
import { parseE1Envelope } from "@/shared/schemas/e2ee"
import type { OwnerScope } from "@/shared/domain/ownerScope"
import type { KeySet } from "@/modules/e2ee/domain/repositories/KeySetRepository"
import { lockKeySetForWrite } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import { findListGroupIds, lockGroupsForWrite } from "@/modules/e2ee/infrastructure/groupEncryptionState"
import { E2EE_TABLE_OF, type E2eeColumnValues, type E2eeRowTable } from "@/modules/e2ee/domain/encryptedColumns"
import type { GroupEncryption } from "@/modules/e2ee/domain/groupEncryption"
import {
  ClientTooOldError,
  assertClientVersion,
  assertGroupClientVersion,
  rejectEncryptedColumns,
} from "../e2eeRules"
import { MergeTimedOutError } from "../errors"
import { CREATED_FIELDS } from "../pushPatches"
import {
  items,
  tags,
  itemTags,
  shoppingLists,
  listItems,
  syncOperations,
} from "@/infrastructure/db/drizzle/schema"

type LocalTag = MergeData["tags"][number]

export interface MergeResult {
  success: boolean
  mergedCounts: {
    items: number
    tags: number
    lists: number
    listItems: number
    history: number
  }
  /**
   * レコード単位で取り込めなかった件数（#116）。
   * タグの関連付けだけのスキップや、同じユーザーが取り込み済みのレコード（再試行の重複）は数えない
   */
  failedCount: number
  /**
   * レコード単位で取り込めなかったもの（#144）。index は data の各配列（検証を通ったもの）での位置。
   * router が、リクエストの中での位置（NotImportedRecordRef.requestIndex）に戻す。failedCount と同じ件数
   */
  failedRecords: Array<{ entity: MergeEntityName; index: number }>
  /** 同じユーザーが前回までに取り込み済みだったレコードの件数（分割送信の再試行で送り直した分） */
  alreadyMergedCount: number
  /** トランザクション全体が失敗した（何も取り込まれていない） */
  fatal: boolean
  /**
   * ID を付け替えたタグ（ゲストのタグの ID が、ほかのユーザーのタグと重なった場合）。
   * クライアントは、後から送るアイテム・リストアイテムの tagIds をこれで付け替える
   */
  idMappings: Array<{ entity: "tag"; localId: string; serverId: string }>
  errors: string[]
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

type SavepointResult = { ok: true } | { ok: false; error: DbErrorKind }

/**
 * 取り込みの時間の上限（#404）。sync.pull は 60 秒より前に始まった書き込みを確定済みと見なすので、それを超えて確定させない。
 * 確かめてから COMMIT が届くまでに止まっても、idleMs で接続ごと取り消され、合わせて 60 秒より短い
 */
export interface MergeTimeLimits {
  /** トランザクションが始まってから、確定してよい長さ */
  totalMs: number
  /** 1 つの SQL の長さ */
  statementMs: number
  /** 次の SQL を待つ長さ */
  idleMs: number
}

const MERGE_TIME_LIMITS: MergeTimeLimits = { totalMs: 45_000, statementMs: 30_000, idleMs: 10_000 }

/** statement_timeout で SQL が止められた（query_canceled） */
const isStatementTimeout = (error: unknown) => describeDbError(error).code === "57014"

/**
 * 1 件分の書き込みを SAVEPOINT で囲んで実行する。
 * PostgreSQL では、トランザクション内で 1 文が失敗すると、以降の文がすべて
 * "current transaction is aborted" で失敗する。SAVEPOINT 単位で囲めば、失敗した分だけが
 * ロールバックされ、ほかのデータのマージを続けられる。
 * 失敗したときは、ログに残してよいエラーの種類（PG の code・制約名・テーブル名）を返す。
 * ログは、取り込み済みかどうかを判定した後で、呼び出し側が出す。
 * SQL の時間切れは、その 1 件の失敗にせず、全体を取り消すために投げる（#404）
 */
async function inSavepoint(tx: Tx, fn: (sp: Tx) => Promise<void>): Promise<SavepointResult> {
  try {
    await tx.transaction(async (sp) => {
      await fn(sp as unknown as Tx)
    })
    return { ok: true }
  } catch (error) {
    if (isStatementTimeout(error)) throw error
    return { ok: false, error: describeDbError(error) }
  }
}

/** 原因の調査用のログ。データの中身や値（detail・params）は出さず、対象とエラーの種類だけを記録する */
function logMergeFailure(label: string, error: DbErrorKind) {
  console.error(`[DataMerge] ${label} のマージに失敗 (${formatDbErrorKind(error)})`)
}

/**
 * ローカルデータをサーバーにマージするサービス
 * ログイン時に IndexedDB のデータを PostgreSQL に移行
 */
export class DataMergeService {
  /** @param limits 時間の上限（テストで差し込む） */
  constructor(private readonly limits: MergeTimeLimits = MERGE_TIME_LIMITS) {}

  /** 1 つの SQL と、次の SQL を待つ長さの上限を、このトランザクションだけに付ける */
  private async setTimeouts(tx: Tx): Promise<void> {
    const { statementMs, idleMs } = this.limits
    await tx.execute(
      sql`SELECT set_config('statement_timeout', ${`${statementMs}ms`}, true), set_config('idle_in_transaction_session_timeout', ${`${idleMs}ms`}, true)`
    )
  }

  /** 始まってから上限を超えていたら投げる（now() はトランザクションの開始時刻で、行の updated_at と同じ） */
  private async assertWithinTime(tx: Tx): Promise<void> {
    const [row] = await tx.execute<{ elapsedMs: number }>(
      sql`SELECT (extract(epoch FROM clock_timestamp() - now()) * 1000)::float8 AS "elapsedMs"`
    )
    if (!(row.elapsedMs <= this.limits.totalMs)) throw new MergeTimedOutError()
  }

  /**
   * ローカルデータをサーバーにマージ
   * @param userId ログインユーザーID
   * @param data ローカルデータ
   * @param targetGroupId マージ先のグループID（省略時は個人のデータ）
   * @param protocolVersion 端末の同期の版。暗号化したグループに入った利用者の版 3 なら ClientTooOldError（#300）
   */
  async merge(
    userId: string,
    data: MergeData,
    targetGroupId?: string,
    protocolVersion: number = OLDEST_SYNC_PROTOCOL_VERSION
  ): Promise<MergeResult> {
    const errors: string[] = []
    const idMappings: MergeResult["idMappings"] = []
    // ゲストのタグの ID → サーバーで使う ID（付け替えたものだけ）
    const tagIdMap = new Map<string, string>()
    const resolveTagId = (id: string) => tagIdMap.get(id) ?? id
    const failedRecords: MergeResult["failedRecords"] = []
    let alreadyMergedCount = 0
    const mergedCounts = {
      items: 0,
      tags: 0,
      lists: 0,
      listItems: 0,
      history: 0,
    }

    // マージ先グループを決定
    // targetGroupIdが指定されていなければ個人アイテムとして扱う（groupId = undefined）
    const groupId = targetGroupId

    const now = new Date()

    // 今回のマージで作成したタグID（アイテムへのタグ付けで常に許可）
    const mergedTagIds = new Set<string>()

    // 今回のマージで作成したリストID（履歴・リストアイテムの紐付け先として常に許可）
    const mergedListIds = new Set<string>()

    // 利用者の鍵の組（トランザクションの最初にロックして読む。#299）
    let keySet: KeySet | null = null
    // 書き込み先のグループの状態（鍵の組の後にロックして読む。#300）
    let groupStates: Map<string, GroupEncryption> = new Map()

    /** ロックしたグループの状態。個人のデータなら null。行のグループが途中で替わった（ロックしていない）なら undefined */
    const lockedGroup = (id: string | null | undefined): GroupEncryption | null | undefined =>
      id ? groupStates.get(id) : null

    // 書き込めるリスト（今回作成したリスト、または自分がアクセスできる既存リストのみ）のスコープ。書き込めなければ null
    const writableListScope = async (executor: DbExecutor, listId: string): Promise<OwnerScope | null> => {
      if (mergedListIds.has(listId)) {
        return { userId, groupId: groupId ?? null }
      }
      const scope = await findListScope(executor, listId)
      if (scope === null || !(await canAccessScope(executor, scope, userId))) return null
      const group = lockedGroup(scope.groupId)
      if (group === undefined) return null
      if (group) assertGroupClientVersion(group, protocolVersion)
      return scope
    }

    /** 操作の記録に入れる中身。切り替えの始まったグループの分には、中身を残さない（#300） */
    const payloadToLog = (scopeGroupId: string | null | undefined, content: Record<string, unknown>): string =>
      JSON.stringify(lockedGroup(scopeGroupId)?.encryptionStartedAt ? { groupId: scopeGroupId } : content)

    /**
     * INSERT に失敗したレコードが、同じユーザーが前回までに取り込んだもの（同じ ID・個人のデータ）か。
     * 分割して送った途中で失敗し、再試行で送り直した分を、失敗として数えないために使う（#116）
     */
    const isAlreadyMerged = async (
      executor: DbExecutor,
      entity: SyncPushEntity,
      id: string
    ): Promise<boolean> => {
      try {
        // 取り込んだ後にサーバーで削除したものも「取り込み済み」とする（送り直しで復活させない。#144）
        const scope = await findEntityScope(executor, entity, id, { includeDeleted: true })
        return scope !== null && scope.userId === userId && (scope.groupId ?? undefined) === groupId
      } catch (error) {
        if (isStatementTimeout(error)) throw error
        return false
      }
    }

    /** INSERT に失敗したレコードを、取り込み済みか失敗かに振り分ける（失敗のときだけログに残す） */
    const handleInsertFailure = async (
      executor: DbExecutor,
      entity: SyncPushEntity,
      id: string,
      ref: MergeResult["failedRecords"][number],
      message: string,
      error: DbErrorKind
    ) => {
      if (await isAlreadyMerged(executor, entity, id)) {
        alreadyMergedCount++
        return
      }
      logMergeFailure(`${entity}:${id}`, error)
      recordFailure(ref, message)
    }

    /** レコード単位で取り込めなかった（どのレコードかを記録する） */
    const recordFailure = (ref: MergeResult["failedRecords"][number], message: string) => {
      failedRecords.push(ref)
      errors.push(message)
    }

    /**
     * 利用者の状態では書けない値（#299）なら、書かずに記録して true を返す。
     * 前に平文で取り込んだものの送り直しは、取り込み済みとして数える
     */
    const isDenied = async (
      executor: DbExecutor,
      target: {
        entity: SyncPushEntity
        id: string
        groupId: string | null | undefined
        row: E2eeColumnValues<E2eeRowTable>
      },
      ref: MergeResult["failedRecords"][number],
      label: string
    ): Promise<boolean> => {
      const group = lockedGroup(target.groupId)
      const reason =
        group === undefined
          ? "invalid_reference"
          : rejectEncryptedColumns(keySet, group, E2EE_TABLE_OF[target.entity], target.row)
      if (!reason) return false
      if (ref.entity !== "history" && (await isAlreadyMerged(executor, target.entity, target.id))) alreadyMergedCount++
      else recordFailure(ref, `${label} のマージに失敗（${reason}）`)
      return true
    }

    /** タグを 1 件 INSERT する（同期ログも記録する） */
    const insertTag = (tx: Tx, tag: LocalTag, id: string) =>
      inSavepoint(tx, async (sp) => {
        await sp.insert(tags).values({
          id,
          name: tag.name,
          userId, // 作成者を設定
          groupId,
          createdAt: tag.createdAt,
          // updated_at は DB の既定値（now()）にする（#62 O3b）
          fieldModifiedAt: createdFieldTimes(CREATED_FIELDS.tag),
        })

        // 同期ログを記録
        await sp.insert(syncOperations).values({
          id: crypto.randomUUID(),
          userId,
          entity: "tag",
          entityId: id,
          operation: "create",
          payload: payloadToLog(groupId, { ...tag, id, groupId }),
          createdAt: now,
        })
      })

    /** ゲストのタグを、サーバーの別の ID のタグとして扱う（アイテム・リストアイテムの参照も付け替える） */
    const mapTag = (localId: string, serverId: string) => {
      tagIdMap.set(localId, serverId)
      mergedTagIds.add(serverId)
      idMappings.push({ entity: "tag", localId, serverId })
    }

    /**
     * ゲストのタグの ID が、ほかのユーザー（またはグループ）のタグと重なったときは、新しい ID で作る。
     * 同じブラウザで別のアカウントが先に取り込んだ場合に起きる（ゲストのデータが IndexedDB に残っていたため）
     */
    const createTagWithNewId = async (tx: Tx, tag: LocalTag): Promise<boolean> => {
      const newId = crypto.randomUUID()
      const created = await insertTag(tx, tag, newId)
      if (!created.ok) {
        logMergeFailure(`tag:${tag.id}（新しい ID での作成）`, created.error)
        return false
      }
      mergedCounts.tags++
      mapTag(tag.id, newId)
      return true
    }

    // トランザクションでまとめて実行
    try {
      await db.transaction(async (tx) => {
        await this.setTimeouts(tx)
        // 同じ利用者の書き込みと移行済みの判定を順に並べる（sync.push と同じ）
        keySet = await lockKeySetForWrite(tx, userId)
        assertClientVersion(keySet, protocolVersion)
        // 切り替えの完了・鍵の入れ替えと並べる（sync.push と同じ順。#300）
        const listIds = [...data.listItems, ...data.history].map((entry) => entry.listId)
        groupStates = await lockGroupsForWrite(tx, [
          ...(groupId ? [groupId] : []),
          ...(await findListGroupIds(tx, [...new Set(listIds)])),
        ])
        const targetGroup = lockedGroup(groupId)
        if (targetGroup) assertGroupClientVersion(targetGroup, protocolVersion)

        // 1. タグをマージ（アイテムより先に）
        // 名前ではまとめない。同じ名前の自分のタグへの付け替えは、端末が送る前にする（planGuestTagMerge。#298）
        for (const [index, tag] of data.tags.entries()) {
          const label = `タグ ${tag.id}`
          const target = { entity: "tag" as const, id: tag.id, groupId, row: tag }
          if (await isDenied(tx, target, { entity: "tags", index }, label)) continue
          const result = await insertTag(tx, tag, tag.id)
          if (result.ok) {
            // ロールバックされた場合に残らないよう、成功してから記録する
            mergedTagIds.add(tag.id)
            mergedCounts.tags++
            continue
          }
          // 同じユーザーが取り込み済み（分割送信の再試行など）なら、失敗に数えない
          if (await isAlreadyMerged(tx, "tag", tag.id)) {
            alreadyMergedCount++
            continue
          }
          // ID がほかのユーザーのタグと重なった（主キーの重複で、その ID の行がある）なら、付け替える。
          // 端末が暗号化した名前は行の ID に結び付いていて（AAD）、付け替えると解けなくなるので、失敗にする（#299）
          const isForeignId =
            parseE1Envelope(tag.name) === null &&
            result.error.code === "23505" && (await findEntityScope(tx, "tag", tag.id, { includeDeleted: true }).catch(() => null)) !== null
          if (isForeignId && (await createTagWithNewId(tx, tag))) continue

          await handleInsertFailure(
            tx,
            "tag",
            tag.id,
            { entity: "tags", index },
            `${label} のマージに失敗`,
            result.error
          )
        }

        // 2. アイテムをマージ
        for (const [index, item] of data.items.entries()) {
          // ID を付け替えたタグを参照していれば、付け替え後の ID にする
          const itemTagIds = item.tagIds.map(resolveTagId)
          const label = `アイテム ${item.id}`
          const target = { entity: "item" as const, id: item.id, groupId, row: item }
          if (await isDenied(tx, target, { entity: "items", index }, label)) continue
          const result = await inSavepoint(tx, async (sp) => {
            await sp.insert(items).values({
              id: item.id,
              name: item.name,
              quantity: item.quantity,
              memo: item.memo ?? null,
              userId, // 作成者を設定
              groupId,
              purchasedAt: item.purchasedAt ?? null,
              createdAt: item.createdAt,
              fieldModifiedAt: createdFieldTimes(CREATED_FIELDS.item),
            })

            // タグの関連を中間テーブルに挿入
            // 今回作成したタグ、またはアイテムと同じスコープの既存タグのみ関連付ける
            const allowedTagIds: string[] = []
            for (const tagId of itemTagIds) {
              const allowed = await areTagsInScope([tagId], { userId, groupId }, {
                executor: sp,
                allowedTagIds: mergedTagIds,
              })
              if (allowed) {
                allowedTagIds.push(tagId)
              } else {
                errors.push(`${label} のタグの関連付けをスキップ（タグにアクセスできません）`)
              }
            }
            for (const tagId of allowedTagIds) {
              // タグが存在しない場合などはその関連だけスキップ（失敗しても SAVEPOINT 内を汚さない）
              const linked = await inSavepoint(sp, async (inner) => {
                await inner.insert(itemTags).values({
                  itemId: item.id,
                  tagId,
                })
              })
              if (!linked.ok) logMergeFailure(`itemTag:${item.id}:${tagId}`, linked.error)
            }

            await sp.insert(syncOperations).values({
              id: crypto.randomUUID(),
              userId,
              entity: "item",
              entityId: item.id,
              operation: "create",
              payload: payloadToLog(groupId, { ...item, tagIds: itemTagIds, groupId }),
              createdAt: now,
            })
          })
          if (result.ok) {
            mergedCounts.items++
          } else {
            await handleInsertFailure(
              tx,
              "item",
              item.id,
              { entity: "items", index },
              `${label} のマージに失敗`,
              result.error
            )
          }
        }

        // 3. リストをマージ
        for (const [index, list] of data.lists.entries()) {
          const label = `リスト ${list.id}`
          const target = { entity: "list" as const, id: list.id, groupId, row: list }
          if (await isDenied(tx, target, { entity: "lists", index }, label)) continue
          const result = await inSavepoint(tx, async (sp) => {
            await sp.insert(shoppingLists).values({
              id: list.id,
              name: list.name,
              status: list.status,
              userId, // 作成者を設定
              groupId,
              createdAt: list.createdAt,
              completedAt: list.completedAt ?? null,
              purchasedAt: list.purchasedAt ?? null,
              location: list.location ?? null,
              fieldModifiedAt: createdFieldTimes(CREATED_FIELDS.list),
            })

            await sp.insert(syncOperations).values({
              id: crypto.randomUUID(),
              userId,
              entity: "list",
              entityId: list.id,
              operation: "create",
              payload: payloadToLog(groupId, { ...list, groupId }),
              createdAt: now,
            })
          })
          if (result.ok) {
            mergedListIds.add(list.id)
            mergedCounts.lists++
          } else {
            await handleInsertFailure(
              tx,
              "list",
              list.id,
              { entity: "lists", index },
              `${label} のマージに失敗`,
              result.error
            )
          }
        }

        // 4. リストアイテムをマージ
        for (const [index, listItem] of data.listItems.entries()) {
          const label = `リストアイテム ${listItem.id}`
          const scope = await writableListScope(tx, listItem.listId)
          if (!scope) {
            // 前に取り込んだ後でリストごと消したもの。送り直しても失敗に数えない
            if (await isAlreadyMerged(tx, "listItem", listItem.id)) {
              alreadyMergedCount++
              continue
            }
            recordFailure(
              { entity: "listItems", index },
              `${label} のマージに失敗（リストにアクセスできません）`
            )
            continue
          }
          // 個人の行かどうかは、親のリストで決まる
          const target = { entity: "listItem" as const, id: listItem.id, groupId: scope.groupId, row: listItem }
          if (await isDenied(tx, target, { entity: "listItems", index }, label)) continue
          const listItemTagIds = listItem.tagIds.map(resolveTagId)
          const result = await inSavepoint(tx, async (sp) => {
            await sp.insert(listItems).values({
              id: listItem.id,
              listId: listItem.listId,
              name: listItem.name,
              quantity: listItem.quantity,
              memo: listItem.memo ?? null,
              tagIds: listItemTagIds,
              userId, // 作成者を設定
              groupId,
              checked: listItem.checked,
              createdAt: listItem.createdAt,
              fieldModifiedAt: createdFieldTimes(CREATED_FIELDS.listItem),
            })

            await sp.insert(syncOperations).values({
              id: crypto.randomUUID(),
              userId,
              entity: "listItem",
              entityId: listItem.id,
              operation: "create",
              payload: payloadToLog(scope.groupId, { ...listItem, tagIds: listItemTagIds, groupId }),
              createdAt: now,
            })
          })
          if (result.ok) {
            mergedCounts.listItems++
          } else {
            await handleInsertFailure(
              tx,
              "listItem",
              listItem.id,
              { entity: "listItems", index },
              `${label} のマージに失敗`,
              result.error
            )
          }
        }

        // 5. 履歴をマージ（リストのpurchasedAtを更新）
        for (const [index, history] of data.history.entries()) {
          const scope = await writableListScope(tx, history.listId)
          if (!scope) {
            recordFailure({ entity: "history", index }, `履歴のマージに失敗（リストにアクセスできません）`)
            continue
          }
          const target = { entity: "list" as const, id: history.listId, groupId: scope.groupId, row: history }
          if (await isDenied(tx, target, { entity: "history", index }, "履歴")) continue
          let notFound = false
          const result = await inSavepoint(tx, async (sp) => {
            // 履歴データをリストのpurchasedAt/locationとして反映
            // 他人のリストを上書きしないよう、今回作成したリスト以外は作成者本人のリストに限定する
            const updated = await sp
              .update(shoppingLists)
              .set({
                purchasedAt: history.purchasedAt,
                location: history.location ?? null,
                ...touchFields(shoppingLists, ["purchasedAt", "location"]),
              })
              .where(
                and(
                  notDeleted(shoppingLists),
                  mergedListIds.has(history.listId)
                    ? eq(shoppingLists.id, history.listId)
                    : and(eq(shoppingLists.id, history.listId), eq(shoppingLists.userId, userId))
                )
              )
              .returning({ id: shoppingLists.id })
            if (updated.length === 0) {
              notFound = true
              return
            }

            await sp.insert(syncOperations).values({
              id: crypto.randomUUID(),
              userId,
              entity: "list",
              entityId: history.listId,
              operation: "update",
              payload: payloadToLog(scope.groupId, {
                id: history.listId,
                purchasedAt: history.purchasedAt,
                location: history.location,
                groupId,
              }),
              createdAt: now,
            })
          })
          // 履歴は UPDATE なので、送り直しても同じ値で上書きされるだけ（重複にならない）
          if (notFound) {
            recordFailure({ entity: "history", index }, `履歴のマージに失敗（リストにアクセスできません）`)
          } else if (result.ok) {
            mergedCounts.history++
          } else {
            logMergeFailure(`history:${history.id}`, result.error)
            recordFailure({ entity: "history", index }, `履歴のマージに失敗`)
          }
        }

        // 確定の直前に確かめる。この後に SQL を足さない（#404）
        await this.assertWithinTime(tx)
      })

      return {
        success: errors.length === 0,
        mergedCounts,
        failedCount: failedRecords.length,
        failedRecords,
        alreadyMergedCount,
        fatal: false,
        idMappings,
        errors,
      }
    } catch (error) {
      if (error instanceof ClientTooOldError || error instanceof DepartedUserError) throw error
      if (error instanceof MergeTimedOutError || isStatementTimeout(error)) {
        const count = Object.values(data).reduce((sum, records) => sum + records.length, 0)
        console.error(`[DataMerge] 時間の上限を超えたので取り消した (${count} 件)`)
        throw error instanceof MergeTimedOutError ? error : new MergeTimedOutError()
      }
      // トランザクションごとロールバックされ、何も取り込まれていない
      return {
        success: false,
        mergedCounts: { items: 0, tags: 0, lists: 0, listItems: 0, history: 0 },
        failedCount: 0,
        failedRecords: [],
        alreadyMergedCount: 0,
        fatal: true,
        idMappings: [],
        // DB のエラーのメッセージには値が入りうるので、種類だけを出す（ルーターがログに出す）
        errors: [`マージ処理に失敗しました (${formatDbErrorKind(describeDbError(error))})`],
      }
    }
  }
}

export const dataMergeService = new DataMergeService()
