import { z } from "./z"
import {
  MERGE_LIMITS,
  REQUEST_LIMITS,
  TEXT_LIMITS,
  boundedRecordSchema,
  isWithinRecordBytes,
} from "./limits"
import { TEXT_BYTE_LIMITS, encryptedTextSchema, expectedUserIdSchema } from "./e2ee"

// 既存の import（@/shared/schemas/sync の MERGE_LIMITS）のために再エクスポートする
export { MERGE_LIMITS }

/**
 * 同期可能なエンティティタイプ
 */
export const syncEntitySchema = z.enum([
  "item",
  "tag",
  "list",
  "listItem",
  "history",
])

export type SyncEntity = z.infer<typeof syncEntitySchema>

/**
 * 同期操作タイプ
 */
export const syncOperationTypeSchema = z.enum(["create", "update", "delete"])

export type SyncOperationType = z.infer<typeof syncOperationTypeSchema>

/**
 * 同期キューアイテム（クライアント側）
 */
export const syncQueueItemSchema = z.object({
  id: z.string().uuid(),
  entity: syncEntitySchema,
  entityId: z.string().uuid(),
  operation: syncOperationTypeSchema,
  payload: boundedRecordSchema,
  createdAt: z.coerce.date(),
  retryCount: z.number().int().min(0).default(0),
})

export type SyncQueueItem = z.infer<typeof syncQueueItemSchema>

/**
 * 同期のプロトコルのバージョン（#62 O4）。
 * 版を上げるとき、サーバーは現在と 1 つ前のバージョンを、少なくとも 30 日間受け付ける（docs/features/offline-support.md）
 *
 * 版 2（#298）: 買い物の完了・履歴の取り消しの patch に、端末が書き換えた商品の ID（itemIds）を入れ、
 * サーバーは名前で照合せずに ID で当てる。版 1（名前で照合）は、全員がログインし直して版 2 の端末になったことを
 * 確かめ、30 日を待たずに外した（2026-12-22）
 */
export const SYNC_PROTOCOL_VERSION = 3
/** 版 4 は、端末がまだ名乗らない（#300 の段階 2 で SYNC_PROTOCOL_VERSION を上げる）。先にサーバーで受け付ける */
export const SUPPORTED_SYNC_PROTOCOL_VERSIONS: readonly number[] = [2, 3, 4]
/**
 * 版 3（#299）: 個人の行の名前・メモ・購入場所を `e1.` で送れる端末。操作の形は版 2 と同じ。
 * 暗号化を始めた利用者には、この版より前の同期を CLIENT_TOO_OLD で断る
 */
export const E2EE_SYNC_PROTOCOL_VERSION = 3
/**
 * 版 4（#300）: グループの行の値を `e1.g` で読み書きできる端末。操作の形は版 2 と同じ。
 * 暗号化したグループに一度でも入った利用者には、この版より前の同期を CLIENT_TOO_OLD で断る
 */
export const GROUP_E2EE_SYNC_PROTOCOL_VERSION = 4
/** 受け付ける一番古い版。sync.merge で版を省略したとき（#299 の段階 2 までの端末）は、この版とみなす */
export const OLDEST_SYNC_PROTOCOL_VERSION = 2
/** 対応外の protocolVersion のときの、エラーのメッセージ（クライアントはこれで強制更新に進む） */
export const CLIENT_TOO_OLD = "CLIENT_TOO_OLD"

/** sync.push で送れるエンティティ（履歴はリストとして送る） */
export const syncPushEntitySchema = z.enum(["item", "tag", "list", "listItem"])

export type SyncPushEntity = z.infer<typeof syncPushEntitySchema>

/**
 * sync.push の操作の種類。finishShopping（買い物の完了）と revertHistory（履歴の取り消し）は、
 * リスト（entity: "list"）に対する複合操作（#62 O4b）
 */
export const syncPushOperationTypeSchema = z.enum(["create", "update", "delete", "finishShopping", "revertHistory"])

export type SyncPushOperationType = z.infer<typeof syncPushOperationTypeSchema>

/** 複合操作の種類か（リストに対してだけ使える） */
export function isCompoundOperationType(type: SyncPushOperationType): type is "finishShopping" | "revertHistory" {
  return type === "finishShopping" || type === "revertHistory"
}

/**
 * patch の JSON の大きさの上限（バイト）。リストに対する複合操作だけ大きい（#298）。
 * リスト以外への複合操作は必ず断られるので、大きな patch を操作の記録（sync_operations）に残さないよう、ほかの操作と同じにする
 */
export function pushPatchByteLimit(op: { entity: SyncPushEntity; type: SyncPushOperationType }): number {
  return op.entity === "list" && isCompoundOperationType(op.type)
    ? REQUEST_LIMITS.compoundRecordBytes
    : REQUEST_LIMITS.recordBytes
}

/** 操作の時刻（クライアントの時刻をサーバー時刻で補正したもの。ISO 8601） */
const operationTimeSchema = z.string().datetime({ offset: true })

/**
 * sync.push の 1 件の操作（#62 O4）。
 * patch の中身はエンティティと種類ごとにサーバーで検証し、不正ならその操作だけ rejected にする
 * （1 件の不正で、ほかの操作を止めない）。patch の大きさだけは入力の検証で拒否する（クライアントはキューに積むときに同じ上限で検証する）
 */
export const syncPushOperationSchema = z
  .object({
    /** クライアントで採番した操作の ID（冪等キー） */
    opId: z.string().uuid(),
    entity: syncPushEntitySchema,
    /** クライアントで採番したエンティティの ID */
    entityId: z.string().uuid(),
    type: syncPushOperationTypeSchema,
    /**
     * 変更したフィールドだけ（作成では全フィールド）。JSON で REQUEST_LIMITS.recordBytes まで（#72）。
     * リストに対する複合操作だけは REQUEST_LIMITS.compoundRecordBytes まで（#298。pushPatchByteLimit）
     */
    patch: z.record(z.string(), z.unknown()).optional(),
    /** patch の各フィールドの操作時刻。ないフィールドは clientTime を使う。キーは REQUEST_LIMITS.pushFieldTimes 個まで */
    fieldTimes: z
      .record(z.string().max(64), operationTimeSchema)
      .refine((times) => Object.keys(times).length <= REQUEST_LIMITS.pushFieldTimes, {
        message: `fieldTimes は ${REQUEST_LIMITS.pushFieldTimes} 件までです`,
      })
      .optional(),
    /** 操作全体の時刻 */
    clientTime: operationTimeSchema,
  })
  .superRefine((op, ctx) => {
    if (op.patch === undefined) return
    const limit = pushPatchByteLimit(op)
    if (!isWithinRecordBytes(op.patch, limit)) {
      ctx.addIssue({ code: "custom", path: ["patch"], message: `1 件のデータは ${limit} バイト以内です` })
    }
  })

export type SyncPushOperation = z.infer<typeof syncPushOperationSchema>

/**
 * 同期プッシュリクエスト（#62 O4）
 */
export const syncPushInputSchema = z.object({
  protocolVersion: z.number().int(),
  operations: z.array(syncPushOperationSchema).max(REQUEST_LIMITS.pushOperations),
  expectedUserId: expectedUserIdSchema,
})

export type SyncPushInput = z.infer<typeof syncPushInputSchema>

/**
 * 操作の結果
 * - applied: すべて適用した
 * - partial: 一部のフィールドが新しい値に負けて捨てられた（serverRow に最新の行）
 * - duplicate: 同じ opId の操作を処理済み
 * - conflict: 削除済みの行への操作（serverRow に tombstone）
 * - rejected: 適用できない（行がない・使えない・パッチが不正など。serverRow は返さない）
 */
export const syncPushStatusSchema = z.enum(["applied", "partial", "duplicate", "conflict", "rejected"])

export type SyncPushStatus = z.infer<typeof syncPushStatusSchema>

export const syncPushResultSchema = z.object({
  opId: z.string().uuid(),
  status: syncPushStatusSchema,
  reason: z.string().optional(),
  /** 呼び出し元が使える行だけ（#69） */
  serverRow: z.record(z.string(), z.unknown()).optional(),
})

export type SyncPushResult = z.infer<typeof syncPushResultSchema>

/**
 * 同期プッシュレスポンス
 */
export const syncPushOutputSchema = z.object({
  /** サーバーの時刻（クライアントは時計のずれの補正に使う） */
  serverTime: z.string(),
  results: z.array(syncPushResultSchema),
  /** 利用者の今の鍵の世代（#299。鍵の組がなければ null）。端末は、自分の鍵の世代と違えば作り直しに気づく。前の版のサーバーは返さない */
  e2eeGeneration: z.number().int().nullish(),
})

export type SyncPushOutput = z.infer<typeof syncPushOutputSchema>

/**
 * 同期プルリクエスト（#62 O5）
 * cursor は前回の nextCursor（不透明な文字列）。省略すると最初から全件
 */
export const syncPullInputSchema = z.object({
  cursor: z.string().max(REQUEST_LIMITS.pullCursor).optional(),
  protocolVersion: z.number().int(),
  expectedUserId: expectedUserIdSchema,
})

export type SyncPullInput = z.infer<typeof syncPullInputSchema>

/** sync.pull で返すエンティティ */
export type SyncPullEntity = "tags" | "items" | "lists" | "listItems"

const pulledRowsSchema = z.array(z.record(z.string(), z.unknown()))

/** グループの暗号化の状態（#300。plain = 平文、switching = 切り替え中、encrypted = 切り替え済み） */
export const groupEncryptionStateSchema = z.enum(["plain", "switching", "encrypted"])

export type GroupEncryptionState = z.infer<typeof groupEncryptionStateSchema>

/** 入っているグループの鍵の状態。端末は、手元と違うときだけ groupKeys.getState を呼ぶ */
export const syncGroupStateSchema = z.object({
  id: z.string(),
  state: groupEncryptionStateSchema,
  currentKeyId: z.string().nullable(),
  /** メンバーが抜けて、鍵の入れ替えを待っている */
  rotationNeeded: z.boolean(),
  /** 自分が承認できる申し込みの件数 */
  approvableRequests: z.number().int(),
})

export type SyncGroupState = z.infer<typeof syncGroupStateSchema>

/**
 * 同期プルレスポンス（#62 O5）
 * - changes: 前回からの変更（tombstone を含む。アイテムは tagIds つき）
 * - memberships: 所属グループの現在の一覧（前回と変わったら、クライアントはカーソルなしで取り直す）
 * - hasMore が true の間、nextCursor で続きを取る。false になったら nextCursor を保存し、次の pull で使う
 */
export const syncPullOutputSchema = z.object({
  serverTime: z.string(),
  /** 利用者の今の鍵の世代（#299。push と同じ） */
  e2eeGeneration: z.number().int().nullish(),
  changes: z.object({
    tags: pulledRowsSchema,
    items: pulledRowsSchema,
    lists: pulledRowsSchema,
    listItems: pulledRowsSchema,
  }),
  memberships: z.object({ groupIds: z.array(z.string()) }),
  /** 入っているグループの鍵の状態（#300）。前の版のサーバーは返さない */
  groupStates: z.array(syncGroupStateSchema).optional(),
  nextCursor: z.string(),
  hasMore: z.boolean(),
})

export type SyncPullOutput = z.infer<typeof syncPullOutputSchema>

/**
 * サーバーのデータ（sync.merge のレスポンスで返す、エンティティごとの全件）
 */
export const syncServerDataSchema = z.object({
  items: z.array(z.record(z.string(), z.unknown())),
  tags: z.array(z.record(z.string(), z.unknown())),
  lists: z.array(z.record(z.string(), z.unknown())),
  listItems: z.array(z.record(z.string(), z.unknown())),
  history: z.array(z.record(z.string(), z.unknown())),
  syncedAt: z.coerce.date(),
})

export type SyncServerData = z.infer<typeof syncServerDataSchema>

/**
 * 初回ログイン時のマージリクエスト
 */
// マージ入力の上限（MERGE_LIMITS）は limits.ts に置く

// 日付は ISO 文字列（または Date）。Invalid Date は拒否する。null / undefined は coerce せずにそのまま通す
const mergeDate = z.coerce.date()
const mergeId = z.string().uuid()
const mergeTagIds = z.array(mergeId).max(MERGE_LIMITS.tagIdsPerEntity)
const mergeQuantity = z.number().int().min(1).max(TEXT_LIMITS.quantityMax)
const mergeMemo = encryptedTextSchema(TEXT_BYTE_LIMITS.memo).nullish()

// 名前・メモ・購入場所の上限は sync.push と同じ（UTF-8 のバイト数か `e1.` の形。#299）。
// 未知のキーは取り除かれる（クライアントが余分な項目を送っても受け付ける）
export const mergeItemSchema = z.object({
  id: mergeId,
  name: encryptedTextSchema(TEXT_BYTE_LIMITS.itemName).min(1),
  quantity: mergeQuantity,
  memo: mergeMemo,
  tagIds: mergeTagIds,
  purchasedAt: mergeDate.nullish(),
  createdAt: mergeDate,
})

export const mergeTagSchema = z.object({
  id: mergeId,
  name: encryptedTextSchema(TEXT_BYTE_LIMITS.tagName).min(1),
  createdAt: mergeDate,
})

export const mergeListSchema = z.object({
  id: mergeId,
  name: encryptedTextSchema(TEXT_BYTE_LIMITS.listName).min(1),
  status: z.enum(["in_progress", "completed"]),
  createdAt: mergeDate,
  completedAt: mergeDate.nullish(),
  purchasedAt: mergeDate.nullish(),
  location: encryptedTextSchema(TEXT_BYTE_LIMITS.location).nullish(),
})

export const mergeListItemSchema = z.object({
  id: mergeId,
  listId: mergeId,
  name: encryptedTextSchema(TEXT_BYTE_LIMITS.listItemName).min(1),
  quantity: mergeQuantity,
  memo: mergeMemo,
  tagIds: mergeTagIds,
  checked: z.boolean(),
  createdAt: mergeDate,
})

export const mergeHistorySchema = z.object({
  id: mergeId,
  listId: mergeId,
  location: encryptedTextSchema(TEXT_BYTE_LIMITS.location).nullish(),
  purchasedAt: mergeDate,
})

/** 1 件ごとの検証に使う、厳密な入力（`data` 部分） */
export const syncMergeDataSchema = z.object({
  items: z.array(mergeItemSchema).max(MERGE_LIMITS.items),
  tags: z.array(mergeTagSchema).max(MERGE_LIMITS.tags),
  lists: z.array(mergeListSchema).max(MERGE_LIMITS.lists),
  listItems: z.array(mergeListItemSchema).max(MERGE_LIMITS.listItems),
  history: z.array(mergeHistorySchema).max(MERGE_LIMITS.history),
})

export const syncMergeStrictInputSchema = z.object({ data: syncMergeDataSchema })

export type MergeData = z.infer<typeof syncMergeDataSchema>

/**
 * tRPC の入力スキーマ。配列の件数の上限だけをここで検証し（超えると BAD_REQUEST）、
 * 各要素は `parseMergeData` で 1 件ずつ検証する。
 * 形式が不正な 1 件（UUID でないなど）のために、ほかの正しいデータまで取り込めなくならないようにする
 */
export const syncMergeInputSchema = z.object({
  protocolVersion: z.number().int().default(OLDEST_SYNC_PROTOCOL_VERSION),
  expectedUserId: expectedUserIdSchema,
  data: z.object({
    items: z.array(z.unknown()).max(MERGE_LIMITS.items),
    tags: z.array(z.unknown()).max(MERGE_LIMITS.tags),
    lists: z.array(z.unknown()).max(MERGE_LIMITS.lists),
    listItems: z.array(z.unknown()).max(MERGE_LIMITS.listItems),
    history: z.array(z.unknown()).max(MERGE_LIMITS.history),
  }),
})

const MERGE_ENTITY_LABELS = {
  items: "アイテム",
  tags: "タグ",
  lists: "リスト",
  listItems: "リストアイテム",
  history: "履歴",
} as const

/** merge で送るエンティティの種類（`data` のキー） */
export type MergeEntityName = keyof typeof MERGE_ENTITY_LABELS

/**
 * 取り込めなかったレコードの位置（#144）。
 * `requestIndex` は、**そのリクエスト（分割送信の 1 チャンク）の `data[entity]` の配列での位置**（0 始まり）。
 * 全体での位置ではない。ID ではなく位置にするのは、形式が不正で ID が読めないレコードも特定するため
 */
export interface NotImportedRecordRef {
  entity: MergeEntityName
  requestIndex: number
}

/**
 * `syncMergeInputSchema` を通った入力を、要素ごとに検証する。
 * 合わない要素はエラー文にして取り除き、残りを返す（データの中身はエラー文に含めない）
 */
export function parseMergeData(input: z.infer<typeof syncMergeInputSchema>["data"]): {
  data: MergeData
  errors: string[]
  /** 検証でスキップしたレコード（リクエストの中での位置） */
  skipped: NotImportedRecordRef[]
  /** data の各配列の位置 → リクエストの中での位置（サービスでの失敗を、リクエストの位置に戻すため） */
  requestIndexOf: Record<MergeEntityName, number[]>
} {
  const errors: string[] = []
  const skipped: NotImportedRecordRef[] = []
  const requestIndexOf = { items: [], tags: [], lists: [], listItems: [], history: [] } as Record<
    MergeEntityName,
    number[]
  >
  const pick = <T>(key: MergeEntityName, schema: z.ZodType<T>): T[] => {
    const valid: T[] = []
    input[key].forEach((raw, index) => {
      const result = schema.safeParse(raw)
      if (result.success) {
        valid.push(result.data)
        requestIndexOf[key].push(index)
      } else {
        const field = result.error.issues[0]?.path.join(".") || "(全体)"
        errors.push(`${MERGE_ENTITY_LABELS[key]} ${index + 1} 件目の形式が不正なためスキップ（${field}）`)
        skipped.push({ entity: key, requestIndex: index })
      }
    })
    return valid
  }
  return {
    skipped,
    requestIndexOf,
    data: {
      items: pick("items", mergeItemSchema),
      tags: pick("tags", mergeTagSchema),
      lists: pick("lists", mergeListSchema),
      listItems: pick("listItems", mergeListItemSchema),
      history: pick("history", mergeHistorySchema),
    },
    errors,
  }
}

export type SyncMergeInput = z.infer<typeof syncMergeInputSchema>

/**
 * IDマッピング（ローカルID → サーバーID）
 */
export const idMappingSchema = z.object({
  entity: syncEntitySchema,
  localId: z.string().uuid(),
  serverId: z.string().uuid(),
})

export type IdMapping = z.infer<typeof idMappingSchema>

/**
 * マージレスポンス
 */
export const syncMergeOutputSchema = z.object({
  idMappings: z.array(idMappingSchema),
  serverData: syncServerDataSchema,
})

export type SyncMergeOutput = z.infer<typeof syncMergeOutputSchema>
