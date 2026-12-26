import { encryptValue, type PlainText, type SealedValue, type ValueKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import { fieldError, type FieldKind } from "@/modules/e2ee/domain/fieldRules"
import type { CountedNotice } from "@/modules/notifications/domain/notificationKinds"
import type { SyncPushService } from "@/modules/sync/application/services/SyncPushService"
import { REQUEST_LIMITS, TEXT_LIMITS } from "@/shared/schemas/limits"
import { SYNC_PROTOCOL_VERSION, type SyncPushOperation } from "@/shared/schemas/sync"
import { z } from "@/shared/schemas/z"
import type { McpTargetItem, McpTargetQuery, McpTargetReader, McpTargets } from "../../domain/repositories/McpTargetReader"
import { createRequestIds, type RequestIds } from "../../domain/requestIds"
import { decryptOrNull, refuseKeyState } from "./personalData"
import type { McpToolContext, McpToolRefusal, McpToolResult } from "./tool"

/**
 * 書く道具の共通の処理（#304 の design の D4）。
 * - 書き込みは、端末と同じ sync.push を通す。表を直接書かない
 * - 操作と行の ID を request_id から作るので、同じ要求の呼び直しは二重にならない
 * - 呼び直しは、中身を確かめる前に、操作の記録で見分ける
 * - 知らせずに書くことがないよう、書く前に、新しく書く操作の数をお知らせに残す（#433）。残せなければ書かない。
 *   途中で止まった要求の続きや断られた操作があると、お知らせの件数は実際より多くなりうる
 */
export interface McpWriteDeps {
  reader: McpTargetReader
  writer: Pick<SyncPushService, "push" | "recordedResults">
  /** 本人のお知らせに、操作の種類と件数を残す。名前は渡さない */
  noteWrite(userId: string, notice: CountedNotice): Promise<void>
}

// ---- 入力の部品 ----

/** 名前とメモを、端末と同じ規則で確かめる（サーバーが暗号化するので、ここが最後の検証になる） */
const follows = (kind: FieldKind) => (value: string) => fieldError(kind, value) === null

export const requestIdSchema = z
  .string()
  .min(8)
  .max(64)
  .describe("この要求の ID（8〜64 文字）。新しい要求では毎回違う値、同じ要求の呼び直しでは同じ値を使う")
export const nameSchema = (kind: "itemName" | "listName") =>
  z.string().trim().min(1).max(TEXT_LIMITS[kind]).refine(follows(kind))
/** 端末の画面と同じく、前後の空白を取り、空のメモはメモなしにそろえる */
export const memoSchema = z
  .string()
  .trim()
  .max(TEXT_LIMITS.memo)
  .refine(follows("memo"))
  .nullable()
  .transform((memo) => memo || null)

export const WRITE_FIELD_ERRORS = {
  request_id: "request_id は 8〜64 文字の文字列にしてください。",
  name: `name は、空でない ${TEXT_LIMITS.itemName} 文字までの文字列にしてください。改行などの制御文字や、暗号文の形の値は使えません。`,
  quantity: `quantity は 1〜${TEXT_LIMITS.quantityMax} の整数にしてください。`,
  memo: `memo は ${TEXT_LIMITS.memo} 文字までの文字列にしてください。改行とタブのほかの制御文字や、暗号文の形の値は使えません。`,
  tag_ids: `tag_ids は、list_items が返したタグの ID の配列（${REQUEST_LIMITS.tagIds} 件まで）にしてください。`,
} as const

/** 道具の説明に付ける、呼び直しの決まり */
export const RETRY_GUIDE =
  "応答が届かなかったときや、error.code が interrupted のときは、同じ request_id と同じ入力で呼び直すと、二重にせずに続きから書く。"

export const TAG_NOT_FOUND = "見つからないタグがあります。list_items が返したタグの ID を使ってください。"

// ---- 書いた結果 ----

export interface WriteOutcome {
  /** partial = 端末の新しい変更に負けた欄がある、pending = 書けたか分からないか、まだ書いていない */
  status: "done" | "partial" | "failed" | "pending"
  /** 断られた理由の符号 */
  reason?: string
}

const PENDING: WriteOutcome = { status: "pending" }

/** sync.push の結果（"status" か "status:reason"）を、道具の結果にする */
function outcomeOf(result: string | undefined): WriteOutcome {
  if (result === "applied") return { status: "done" }
  if (result === "partial") return { status: "partial" }
  // 記録を読めないときも、済みとは言わない
  return { status: "failed", reason: result?.slice(result.indexOf(":") + 1) ?? "unknown" }
}

export const isWritten = ({ status }: WriteOutcome): boolean => status === "done" || status === "partial"

const INTERRUPTED =
  "途中で止まりました。同じ request_id と同じ入力でもう一度呼ぶと、二重にせずに続きから書きます。"
const REJECTED =
  "書けなかったものがあります。同じ request_id では直りません。list_items で今の状態を確かめてから、"
const RETRY_REJECTED = "書けなかったものだけを、新しい request_id で呼んでください。"
const PARTIAL = "アプリでの新しい変更があり、書かなかった欄があります。list_items で今の値を確かめてください。"

/** 書いた結果をまとめる。1 つでも途中か失敗があれば、エラーにする */
export function summarize(
  request: WriteRequest,
  outcomes: readonly WriteOutcome[],
  data: Record<string, unknown>,
  /** 失敗があったときの、次にすることの案内 */
  retryRejected = RETRY_REJECTED
): McpToolResult {
  const has = (status: WriteOutcome["status"]) => outcomes.some((outcome) => outcome.status === status)
  if (has("pending")) {
    return { ok: false, code: "interrupted", message: INTERRUPTED, data, cause: request.cause }
  }
  if (has("failed")) return { ok: false, code: "rejected", message: REJECTED + retryRejected, data }
  return { ok: true, data: has("partial") ? { ...data, note: PARTIAL } : data }
}

/** 使えない商品の ID。グループのもの・ほかの人のもの・ないもの・読めないものを区別しない */
export function itemsNotFound(ids: readonly string[]): McpToolRefusal {
  return {
    ok: false,
    code: "not_found",
    message: "商品が見つかりません。何も書いていません。list_items で今の商品を確かめてください。",
    data: { not_found_ids: [...ids] },
  }
}

// ---- 1 つの要求 ----

export interface OpenedItem extends McpTargetItem {
  /** 解いた値 */
  name: string
  memo: string | null
}

export type WriteOperation = Pick<SyncPushOperation, "opId" | "entity" | "entityId" | "type" | "patch">

/** 鍵を開いている間の、1 つの書く要求。外の変数に残さない */
export class WriteRequest {
  /** sync.push の途中のエラー（種類だけをログに出す） */
  cause: unknown

  constructor(
    private readonly writer: McpWriteDeps["writer"],
    private readonly userId: string,
    private readonly key: ValueKey,
    private readonly targets: McpTargets,
    /** この要求の、用途と番号ごとの ID */
    readonly idFor: RequestIds
  ) {}

  /** 個人の、消えていないタグだけか */
  hasTags(tagIds: readonly string[]): boolean {
    return tagIds.every((id) => this.targets.tagIds.includes(id))
  }

  /** 商品を解く。使えないもの（個人のものでない・ない・消した・読めない）は null */
  async openItem(id: string): Promise<OpenedItem | null> {
    const item = this.targets.items.find((candidate) => candidate.id === id)
    if (!item) return null
    const name = await decryptOrNull(this.key, { table: "items", column: "name", rowId: id }, item.name)
    if (name === null) return null
    if (item.memo === null) return { ...item, name, memo: null }
    const memo = await decryptOrNull(this.key, { table: "items", column: "memo", rowId: id }, item.memo)
    return memo === null ? null : { ...item, name, memo }
  }

  /** 個人の進行中のリストにある商品の名前。読めないものは除く。多すぎて全部を確かめられなければ null */
  async activeEntryNames(): Promise<string[] | null> {
    const { activeEntries } = this.targets
    if (activeEntries === null) return null
    const names = await Promise.all(
      activeEntries.map(({ id, name }) => decryptOrNull(this.key, { table: "list_items", column: "name", rowId: id }, name))
    )
    return names.filter((name) => name !== null)
  }

  seal(cell: E2eeCell, value: PlainText): Promise<SealedValue> {
    return encryptValue(this.key, cell, value)
  }

  sealOrNull(cell: E2eeCell, value: PlainText | null): Promise<SealedValue> | null {
    return value === null ? null : this.seal(cell, value)
  }

  /** 前の呼び出しで処理した操作の結果。記録があるだけで済みとはしない（断った操作も記録に残る） */
  async recorded(opIds: readonly string[]): Promise<Map<string, WriteOutcome>> {
    const results = await this.writer.recordedResults(this.userId, opIds)
    return new Map([...results].map(([opId, result]) => [opId, outcomeOf(result)]))
  }

  /**
   * 操作を順に書く。途中でエラーになったら、記録にある分を結果にし、残りは pending にする
   * @param before 書くものがあるときだけ、書く前にすること。失敗したら何も書かない
   */
  async push(
    operations: readonly WriteOperation[],
    before?: () => Promise<void>
  ): Promise<Map<string, WriteOutcome>> {
    if (operations.length === 0) return new Map()
    const clientTime = this.targets.now.toISOString()
    try {
      await before?.()
      const { results } = await this.writer.push(
        this.userId,
        operations.map((operation) => ({ ...operation, clientTime })),
        SYNC_PROTOCOL_VERSION
      )
      return new Map(
        results.map(({ opId, status, reason }) => [
          opId,
          // 同時に来た同じ要求が先に書いていれば、reason に元の結果が入る
          outcomeOf(status === "duplicate" ? reason : reason ? `${status}:${reason}` : status),
        ])
      )
    } catch (error) {
      this.cause ??= error
      const opIds = operations.map(({ opId }) => opId)
      const written = await this.recorded(opIds).catch(() => new Map<string, WriteOutcome>())
      return new Map(opIds.map((opId) => [opId, written.get(opId) ?? PENDING]))
    }
  }
}

/**
 * 書く要求の準備をして work を呼ぶ。平文が混じっている間と、鍵が作り直された後は、鍵を開かずに断る。
 * 行を読んだ後に操作の記録を見るので、同時に来た同じ要求が行を変えていても、記録で見分けられる
 */
export async function withWriteRequest(
  { reader, writer }: McpWriteDeps,
  context: McpToolContext,
  {
    tool,
    input: { request_id: requestId, ...input },
    itemIds = [],
    tagIds = [],
    includeActiveEntries = false,
  }: { tool: string; input: { request_id: string } } & Partial<McpTargetQuery>,
  work: (request: WriteRequest) => Promise<McpToolResult>
): Promise<McpToolResult> {
  const targets = await reader.readTargets(context.userId, { itemIds, tagIds, includeActiveEntries })
  const refusal = refuseKeyState(targets, context)
  if (refusal) return refusal
  return context.withDataKey((key, requestKey) =>
    work(new WriteRequest(writer, context.userId, key, targets, createRequestIds(requestKey, { tool, requestId, input })))
  )
}
