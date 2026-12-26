import type { PlainText, SealedValue } from "@/modules/e2ee/domain/crypto"
import type { E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import { fieldError, type FieldKind } from "@/modules/e2ee/domain/fieldRules"
import type { AgentAction } from "@/modules/notifications/domain/agentActivity"
import type { CountedNotificationKind } from "@/modules/notifications/domain/notificationKinds"
import type { GroupWriteGuard, SyncPushService } from "@/modules/sync/application/services/SyncPushService"
import { idSchema } from "@/shared/schemas/common"
import { REQUEST_LIMITS, TEXT_LIMITS } from "@/shared/schemas/limits"
import { PUSH_REJECTIONS, SYNC_PROTOCOL_VERSION, type SyncPushOperation } from "@/shared/schemas/sync"
import { z } from "@/shared/schemas/z"
import { GROUP_REASONS } from "../../domain/groupReasons"
import type { McpTargetItem, McpTargetQuery, McpTargetReader, McpTargets } from "../../domain/repositories/McpTargetReader"
import { createRequestIds, type RequestIds } from "../../domain/requestIds"
import { GROUP_ID_ERROR, GROUP_KEY_WAITING, groupRefusalOf } from "./groupRefusals"
import { openGroup, refuseGroup } from "./openGroup"
import { personalCipher, refuseKeyState, type ScopeCipher } from "./personalData"
import type { McpToolContext, McpToolRefusal, McpToolResult } from "./tool"

/**
 * 書く道具の共通の処理（#304 の design の D4）。
 * - 書き込みは、端末と同じ sync.push を通す。表を直接書かない
 * - 操作と行の ID を request_id から作るので、同じ要求の呼び直しは二重にならない
 * - 呼び直しは、中身を確かめる前に、操作の記録で見分ける
 * - 知らせずに書くことがないよう、書く前に、新しく書く操作の数をお知らせに残す（#433）。残せなければ書かない。
 *   途中で止まった要求の続きや断られた操作があると、お知らせの件数は実際より多くなりうる
 * - グループに書く（#428）ときも同じ道を通す。使えるか・削除の許し・鍵の版は、書くのと同じトランザクションで確かめ直す
 */
export interface McpWriteDeps {
  reader: McpTargetReader
  writer: Pick<SyncPushService, "push" | "recordedResults">
  /** グループに書く操作ごとの確かめ（usableGroup.ts） */
  guardGroup(by: Pick<McpToolContext, "userId" | "tokenId">, groupId: string): GroupWriteGuard
  /**
   * 書くことを、お知らせに残す（writeNotice.ts）。グループに書くなら、残すときに今も書けるかを確かめ、
   * 書けなければ何も残さずに理由を返す
   */
  noteWrite(by: Pick<McpToolContext, "userId" | "tokenId">, note: McpWriteNote): Promise<string | null>
}

/** これから書く操作の種類と件数。平文の名前は渡さない */
export interface McpWriteNote {
  kind: CountedNotificationKind
  itemCount: number
  /** 書く先のグループ。個人なら、ない */
  groupId?: string
  /** 書く値を包んだ、グループの鍵の ID。残すときに今の鍵と違えば断る。グループに書くなら必ず渡す */
  groupKeyId?: string | null
  /** グループから消す商品の名前を、グループの鍵で暗号化したもの */
  deletedNames?: AgentAction["deleted"]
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
/** グループを選べる形の schema にだけ足す。省いた入力では、この欄は「ない」まま（ID の材料に入れないため） */
export const groupIdSchema = idSchema
  .optional()
  .describe("グループの商品を扱うとき、list_groups が返した ID を入れる。省くと個人の商品")

export const WRITE_FIELD_ERRORS = {
  request_id: "request_id は 8〜64 文字の文字列にしてください。",
  group_id: GROUP_ID_ERROR,
  name: `name は、空でない ${TEXT_LIMITS.itemName} 文字までの文字列にしてください。改行などの制御文字や、暗号文の形の値は使えません。`,
  quantity: `quantity は 1〜${TEXT_LIMITS.quantityMax} の整数にしてください。`,
  memo: `memo は ${TEXT_LIMITS.memo} 文字までの文字列にしてください。改行とタブのほかの制御文字や、暗号文の形の値は使えません。`,
  tag_ids: `tag_ids は、list_items が返したタグの ID の配列（${REQUEST_LIMITS.tagIds} 件まで）にしてください。`,
} as const

/** 道具の説明に付ける、呼び直しの決まり */
export const RETRY_GUIDE =
  "応答が届かなかったときや、error.code が interrupted のときは、同じ request_id と同じ入力で呼び直すと、二重にせずに続きから書く。"
/** グループを選べる形の道具の説明に付ける、範囲の決まり */
export const GROUP_GUIDE =
  "group_id を省くと利用者の個人の商品だけ、付けるとそのグループの商品だけを扱う（1 回の呼び出しでは混ぜられない）。グループの商品は、メンバーの全員のもの。"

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
  const reason = result?.slice(result.indexOf(":") + 1) ?? "unknown"
  return { status: "failed", reason: reason === PUSH_REJECTIONS.groupKeyOutdated ? GROUP_REASONS.keyChanging : reason }
}

export const isWritten = ({ status }: WriteOutcome): boolean => status === "done" || status === "partial"

const INTERRUPTED =
  "途中で止まりました。同じ request_id と同じ入力でもう一度呼ぶと、二重にせずに続きから書きます。"
const REJECTED =
  "書けなかったものがあります。同じ request_id では直りません。list_items で今の状態を確かめてから、"
const RETRY_REJECTED = "書けなかったものだけを、新しい request_id で呼んでください。"
const PARTIAL = "アプリでの新しい変更があり、書かなかった欄があります。list_items で今の値を確かめてください。"

/**
 * 書いた結果をまとめる。1 つでも途中か失敗があれば、エラーにする。
 * 1 件も書けておらず、グループの側の理由で断られていれば、その理由だけを返す
 */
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
  if (has("failed")) {
    // 途中で理由が替わったら、最後のもの（今の状態に近い）を返す
    const refusal = outcomes.some(isWritten) ? undefined : groupRefusalOf(outcomes.at(-1)?.reason)
    return refusal ?? { ok: false, code: "rejected", message: REJECTED + retryRejected, data }
  }
  return { ok: true, data: has("partial") ? { ...data, note: PARTIAL } : data }
}

/** 使えない商品の ID。選んだ範囲の外のもの・ほかの人のもの・ないもの・読めないものを区別しない */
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

/** 書く道具の入力に共通の欄。group_id は、グループを選べる形の道具だけが受け取る */
interface WriteInput {
  request_id: string
  group_id?: string
}

export type WriteOperation = Pick<SyncPushOperation, "opId" | "entity" | "entityId" | "type" | "patch">

/** 鍵を開いている間の、1 つの書く要求。外の変数に残さない */
export class WriteRequest {
  /** sync.push の途中のエラー（種類だけをログに出す） */
  cause: unknown

  constructor(
    private readonly deps: Omit<McpWriteDeps, "reader">,
    private readonly by: Pick<McpToolContext, "userId" | "tokenId">,
    private readonly cipher: ScopeCipher,
    private readonly targets: McpTargets,
    /** この要求の、用途と番号ごとの ID */
    readonly idFor: RequestIds
  ) {}

  /** 書く先のグループ。個人なら null */
  get groupId(): string | null {
    return this.targets.group?.groupId ?? null
  }

  /** 作る行に付ける、グループの欄。個人なら付けない */
  get groupField(): { groupId?: string } {
    return this.groupId === null ? {} : { groupId: this.groupId }
  }

  /** 選んだ範囲の、消えていないタグだけか */
  hasTags(tagIds: readonly string[]): boolean {
    return tagIds.every((id) => this.targets.tagIds.includes(id))
  }

  /** 商品を解く。使えないもの（選んだ範囲にない・消した・読めない）は null */
  async openItem(id: string): Promise<OpenedItem | null> {
    const item = this.targets.items.find((candidate) => candidate.id === id)
    if (!item) return null
    const name = await this.cipher.open({ table: "items", column: "name", rowId: id }, item.name)
    if (name === null) return null
    if (item.memo === null) return { ...item, name, memo: null }
    const memo = await this.cipher.open({ table: "items", column: "memo", rowId: id }, item.memo)
    return memo === null ? null : { ...item, name, memo }
  }

  /** 選んだ範囲の進行中のリストにある商品の名前。読めないものは null。多すぎて全部を確かめられなければ、全体が null */
  async activeEntryNames(): Promise<(string | null)[] | null> {
    const { activeEntries } = this.targets
    if (activeEntries === null) return null
    return Promise.all(
      activeEntries.map(({ id, name }) => this.cipher.open({ table: "list_items", column: "name", rowId: id }, name))
    )
  }

  seal(cell: E2eeCell, value: PlainText): Promise<SealedValue> {
    return this.cipher.seal(cell, value)
  }

  /** 読んだ時点でもう、この種類の操作を書けないと分かっている理由。書けそうなら null */
  blockedReason(type: WriteOperation["type"]): string | null {
    const { group } = this.targets
    if (!group) return null
    if (type === "delete" && !group.deleteAllowed) return GROUP_REASONS.deleteOff
    return group.rotationNeeded ? GROUP_REASONS.keyChanging : null
  }

  sealOrNull(cell: E2eeCell, value: PlainText | null): Promise<SealedValue> | null {
    return value === null ? null : this.seal(cell, value)
  }

  /** 前の呼び出しで処理した操作の結果。記録があるだけで済みとはしない（断った操作も記録に残る） */
  async recorded(opIds: readonly string[]): Promise<Map<string, WriteOutcome>> {
    const results = await this.deps.writer.recordedResults(this.by.userId, opIds)
    return new Map([...results].map(([opId, result]) => [opId, outcomeOf(result)]))
  }

  /**
   * 操作を順に書く。途中でエラーになったら、記録にある分を結果にし、残りは pending にする。
   * 書けないと分かっていれば、お知らせも操作の記録も残さずに、全部を failed にする
   * @param note 書くものがあるときだけ、書く前に残すお知らせ。残せなければ何も書かない
   */
  async push(
    operations: readonly WriteOperation[],
    note?: Omit<McpWriteNote, "groupId" | "groupKeyId">
  ): Promise<Map<string, WriteOutcome>> {
    const refuseAll = (reason: string) =>
      new Map<string, WriteOutcome>(operations.map(({ opId }) => [opId, { status: "failed", reason }]))
    const blocked = operations.map(({ type }) => this.blockedReason(type)).find((reason) => reason !== null)
    if (blocked) return refuseAll(blocked)
    if (operations.length === 0) return new Map()
    const clientTime = this.targets.now.toISOString()
    const { group } = this.targets
    const target = group ? { groupId: group.groupId, groupKeyId: group.currentKeyId } : {}
    try {
      const refused = note ? await this.deps.noteWrite(this.by, { ...note, ...target }) : null
      if (refused) return refuseAll(refused)
      const { results } = await this.deps.writer.push(
        this.by.userId,
        operations.map((operation) => ({ ...operation, clientTime })),
        SYNC_PROTOCOL_VERSION,
        this.groupId === null ? undefined : this.deps.guardGroup(this.by, this.groupId)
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
 * 書く要求の準備をして work を呼ぶ。平文が混じっている間・鍵が作り直された後・選んだグループを使えないときは、鍵を開かずに断る。
 * 行を読んだ後に操作の記録を見るので、同時に来た同じ要求が行を変えていても、記録で見分けられる
 * @param query.input 検証を通した入力の全部。request_id のほかは、グループの ID も含めて、操作と行の ID の材料になる
 */
export async function withWriteRequest(
  { reader, ...deps }: McpWriteDeps,
  context: McpToolContext,
  {
    tool,
    input: { request_id: requestId, ...input },
    itemIds = [],
    tagIds = [],
    includeActiveEntries = false,
  }: { tool: string; input: WriteInput } & Partial<Omit<McpTargetQuery, "groupId">>,
  work: (request: WriteRequest) => Promise<McpToolResult>
): Promise<McpToolResult> {
  const { userId, tokenId } = context
  const groupId = input.group_id ?? null
  const targets = await reader.readTargets(userId, { groupId, itemIds, tagIds, includeActiveEntries })
  const { group } = targets
  const refusal = refuseKeyState(targets, context) ?? refuseGroup(group, groupId)
  if (refusal) return refusal
  return context.withDataKey(async (own, requestKey) => {
    const cipher = group ? await openGroup(own, userId, group) : personalCipher(own)
    if (!cipher) return GROUP_KEY_WAITING
    const idFor = createRequestIds(requestKey, { tool, requestId, input })
    return work(new WriteRequest(deps, { userId, tokenId }, cipher, targets, idFor))
  })
}
