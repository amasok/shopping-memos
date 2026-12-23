import Dexie, { type EntityTable, type PromiseExtended, type Table } from "dexie"
import type { DeviceKey, KeySetCopy } from "@/modules/e2ee/domain/deviceKey"
import type { GroupKeyCopies, GroupKeyResetCopy } from "@/modules/e2ee/domain/groupKeyCopy"
import type { ResetCopy } from "@/modules/e2ee/domain/resetCopy"
import type { SyncPushEntity, SyncPushOperationType } from "@/shared/schemas/sync"
import { attachVersionHandlers, watchDbOpen, type DbOpenWatch } from "./versionEvents"

// エンティティ型定義
export interface Tag {
  id: string
  name: string
  groupId?: string  // グループに紐付け（任意）
  createdAt: Date
  updatedAt: Date
}

export interface ShoppingItem {
  id: string
  name: string
  quantity: number
  memo?: string
  tagIds: string[]
  groupId?: string  // グループに紐付け（任意）
  purchasedAt?: Date  // undefined = 未購入, Date = 購入済み
  createdAt: Date
  updatedAt: Date
}

export interface ShoppingList {
  id: string
  name: string
  status: "in_progress" | "completed"
  groupId?: string  // グループに紐付け（任意）
  createdAt: Date
  completedAt?: Date
  purchasedAt?: Date  // 購入日時（購入履歴として表示）
  location?: string   // 購入場所
  updatedAt?: Date    // v10 で追加（それより前のレコードは createdAt で埋める）
}

export interface ListItem {
  id: string
  listId: string
  name: string
  quantity: number
  memo?: string
  tagIds: string[]
  groupId?: string  // グループに紐付け（任意）
  checked: boolean
  createdAt: Date
  updatedAt?: Date  // v10 で追加（それより前のレコードは createdAt で埋める）
}

// PurchaseHistory は廃止
// 購入履歴は ShoppingList.purchasedAt が入っているレコードとして表示

export interface Group {
  id: string
  name: string
  ownerId: string
  inviteCode?: string
  inviteEnabled?: boolean
  createdAt: Date
  updatedAt: Date
  /** メンバー数（ユーザー DB の所属グループのキャッシュだけが持つ。#62 O7） */
  memberCount?: number
}

export interface GroupMember {
  id: string
  groupId: string
  userId: string
  userName: string
  userEmail: string
  role: "owner" | "member"
  joinedAt: Date
}

/**
 * 同期キュー（v10。#62 O6）。ログイン中のユーザー DB だけで使う（ゲストでは積まない）
 * - id は opId（sync.push の冪等キー）。seq は積んだ順（送る順）
 * - pending: 未送信 / inflight: 送信中（圧縮の対象から外す）/ failed: サーバーが拒否した
 * - waitingForKey: グループの鍵が合わずに送れない（#300）。未送信に数え、鍵がそろったら包み直して pending に戻す
 */
export interface SyncQueueItem {
  id: string
  seq: number
  entity: SyncPushEntity
  entityId: string
  type: SyncPushOperationType
  patch?: Record<string, unknown>
  /** patch の各フィールドの操作時刻（補正済み ISO） */
  fieldTimes?: Record<string, string>
  /** 操作全体の時刻（補正済み ISO） */
  clientTime: string
  retryCount: number
  status: "pending" | "inflight" | "failed" | "waitingForKey"
  /**
   * 一度でも送ったか。送ったがレスポンスが届かずに pending に戻した操作は、サーバーで処理済みかもしれないので
   * 圧縮しない（まとめると、再送が duplicate になって後の変更が届かない）
   */
  attempted?: boolean
  /**
   * グループの行への操作（個人の鍵で暗号化しない）。端末の行が消えた後でも見分けるため、積むときに付ける（#299）。
   * false は、グループが消えて、個人の行への操作に変えたもの（#300）
   */
  groupScoped?: boolean
  /** グループの行への操作の、グループの ID（#300。前の版のアプリが積んだ操作にはない） */
  groupId?: string
  lastError?: string
}

/** 同期の状態（v10。ユーザー DB で使う）。値の型は meta.ts の MetaValues */
export interface MetaRecord {
  key: string
  value: unknown
}

/**
 * ログイン時の merge で取り込めなかったゲストのデータ（#144。offline-support.md「4b」）。
 * 通常のテーブルから移すので、ゲストの画面には出ない。そのアカウントの merge でだけ再送する
 */
export interface PendingMergeRecord {
  /** "<userId>:<entity>:<id>" */
  key: string
  entity: "tags" | "items" | "lists" | "listItems"
  /** 取り込めなかった merge のアカウント */
  userId: string
  /** 元のテーブルのレコード（そのまま戻して送れる形） */
  record: Tag | ShoppingItem | ShoppingList | ListItem
  createdAt: Date
}

/**
 * この端末の暗号化の鍵と、サーバーの包みの写し（v11。ユーザー DB だけ。読み書きは deviceKeyStore.ts）と、
 * 作り直しの写し（読み書きは resetCopy.ts）と、グループの鍵の包みの写し（#300。groupKeyStore.ts・groupKeyResetCopy.ts）
 */
export type KeyStoreRecord =
  | ({ id: "key" } & DeviceKey)
  | ({ id: "keySet" } & KeySetCopy)
  | ({ id: "resetCopy" } & ResetCopy)
  | ({ id: "groupKeys" } & GroupKeyCopies)
  | ({ id: "groupKeyResetCopy" } & GroupKeyResetCopy)

/** ゲストの DB の名前（ログイン中はユーザーごとの DB。userDb.ts） */
export const GUEST_DB_NAME = "ShoppingMemosDB"

// Dexie データベースクラス
export class ShoppingMemosDB extends Dexie {
  tags!: EntityTable<Tag, "id">
  items!: EntityTable<ShoppingItem, "id">
  lists!: EntityTable<ShoppingList, "id">
  listItems!: EntityTable<ListItem, "id">
  groups!: EntityTable<Group, "id">
  groupMembers!: EntityTable<GroupMember, "id">
  syncQueue!: EntityTable<SyncQueueItem, "id">
  pendingMerge!: EntityTable<PendingMergeRecord, "key">
  meta!: EntityTable<MetaRecord, "key">
  keyStore!: Table<KeyStoreRecord, KeyStoreRecord["id"]>

  /** beforeOpen は、開く前に待つもの（待たなくてよければ null を返す） */
  constructor(
    name: string = GUEST_DB_NAME,
    private readonly beforeOpen?: () => Promise<void> | null
  ) {
    super(name)

    this.version(1).stores({
      tags: "id, name, createdAt",
      items: "id, name, createdAt, *tagIds",
      lists: "id, status, createdAt",
      listItems: "id, listId, checked",
      history: "id, listId, purchasedAt",
    })

    // v2: ListItem に tagIds を追加
    this.version(2).stores({
      tags: "id, name, createdAt",
      items: "id, name, createdAt, *tagIds",
      lists: "id, status, createdAt",
      listItems: "id, listId, checked, *tagIds",
      history: "id, listId, purchasedAt",
    }).upgrade((tx) => {
      // 既存の listItems に tagIds: [] を追加
      return tx.table("listItems").toCollection().modify((item) => {
        if (!item.tagIds) {
          item.tagIds = []
        }
      })
    })

    // v3: ShoppingItem と ListItem に memo を追加
    this.version(3).stores({
      tags: "id, name, createdAt",
      items: "id, name, createdAt, *tagIds",
      lists: "id, status, createdAt",
      listItems: "id, listId, checked, *tagIds",
      history: "id, listId, purchasedAt",
    })
    // memo はオプショナルなのでマイグレーション不要

    // v4: ShoppingItem に purchasedAt を追加、PurchaseHistory.items を itemIds に変更
    this.version(4).stores({
      tags: "id, name, createdAt",
      items: "id, name, createdAt, purchasedAt, *tagIds",
      lists: "id, status, createdAt",
      listItems: "id, listId, checked, *tagIds",
      history: "id, listId, purchasedAt",
    }).upgrade((tx) => {
      // 既存の history.items を itemIds に変換（空配列に）
      // 既存データは名前しかないのでIDへの変換は不可能
      return tx.table("history").toCollection().modify((record) => {
        record.itemIds = []
        delete record.items
      })
    })

    // v5: グループ機能を追加
    this.version(5).stores({
      tags: "id, name, createdAt",
      items: "id, name, createdAt, purchasedAt, *tagIds",
      lists: "id, status, createdAt",
      listItems: "id, listId, checked, *tagIds",
      history: "id, listId, purchasedAt",
      groups: "id, ownerId, inviteCode, createdAt",
      groupMembers: "id, groupId, userId",
    })

    // v6: 各エンティティにグループ紐付けを追加
    this.version(6).stores({
      tags: "id, name, groupId, createdAt",
      items: "id, name, groupId, createdAt, purchasedAt, *tagIds",
      lists: "id, status, groupId, createdAt",
      listItems: "id, listId, groupId, checked, *tagIds",
      history: "id, listId, groupId, purchasedAt",
      groups: "id, ownerId, inviteCode, createdAt",
      groupMembers: "id, groupId, userId",
    })
    // groupId はオプショナルなのでマイグレーション不要（undefined許容）

    // v7: 同期キューを追加（バックグラウンド同期用）
    this.version(7).stores({
      tags: "id, name, groupId, createdAt",
      items: "id, name, groupId, createdAt, purchasedAt, *tagIds",
      lists: "id, status, groupId, createdAt",
      listItems: "id, listId, groupId, checked, *tagIds",
      history: "id, listId, groupId, purchasedAt",
      groups: "id, ownerId, inviteCode, createdAt",
      groupMembers: "id, groupId, userId",
      syncQueue: "id, entity, createdAt, retryCount",
    })

    // v8: 購入履歴をリストに統合（historyテーブル廃止）
    this.version(8).stores({
      tags: "id, name, groupId, createdAt",
      items: "id, name, groupId, createdAt, purchasedAt, *tagIds",
      lists: "id, status, groupId, createdAt, purchasedAt",
      listItems: "id, listId, groupId, checked, *tagIds",
      history: null, // historyテーブルを削除
      groups: "id, ownerId, inviteCode, createdAt",
      groupMembers: "id, groupId, userId",
      syncQueue: "id, entity, createdAt, retryCount",
    }).upgrade(async (tx) => {
      // 既存のhistoryからlists.purchasedAtを設定
      const histories = await tx.table("history").toArray()
      for (const history of histories) {
        await tx.table("lists").update(history.listId, {
          purchasedAt: history.purchasedAt,
          location: history.location,
        })
      }
    })

    // v9: merge で取り込めなかったゲストのデータを、アカウントごとに残す（#144）
    this.version(9).stores({
      tags: "id, name, groupId, createdAt",
      items: "id, name, groupId, createdAt, purchasedAt, *tagIds",
      lists: "id, status, groupId, createdAt, purchasedAt",
      listItems: "id, listId, groupId, checked, *tagIds",
      groups: "id, ownerId, inviteCode, createdAt",
      groupMembers: "id, groupId, userId",
      syncQueue: "id, entity, createdAt, retryCount",
      pendingMerge: "key, userId",
    })

    // v10: 同期エンジン（#62 O6）。キューを新しい形にし（以前の形のキューは使っていなかったので捨てる）、
    // 同期の状態の meta を足し、リストとリストのアイテムに updatedAt を入れる
    this.version(10).stores({
      tags: "id, name, groupId, createdAt",
      items: "id, name, groupId, createdAt, purchasedAt, *tagIds",
      lists: "id, status, groupId, createdAt, purchasedAt",
      listItems: "id, listId, groupId, checked, *tagIds",
      groups: "id, ownerId, inviteCode, createdAt",
      groupMembers: "id, groupId, userId",
      syncQueue: "id, seq, entityId, status",
      pendingMerge: "key, userId",
      meta: "key",
    }).upgrade(async (tx) => {
      await tx.table("syncQueue").clear()
      const fillUpdatedAt = (row: { createdAt?: Date; updatedAt?: Date }) => {
        if (!row.updatedAt) row.updatedAt = row.createdAt ?? new Date()
      }
      await tx.table("lists").toCollection().modify(fillUpdatedAt)
      await tx.table("listItems").toCollection().modify(fillUpdatedAt)
    })

    // v11: この端末の暗号化の鍵（#299 の段階 3。ユーザー DB だけで使う）。ほかの表は v10 のまま
    this.version(11).stores({ keyStore: "id" })

    // v12: 個人の行の名前を `e1.` のまま入れる（#299 の段階 4）ので、並びにも検索にも使えない name の索引を外す。
    // 値の書き換えには鍵が要るので、ここではせず、鍵が開いている同期の最初に行う（personalValues.ts の sealLocalRows）
    this.version(12).stores({
      tags: "id, groupId, createdAt",
      items: "id, groupId, createdAt, purchasedAt, *tagIds",
    })

    // v13: グループの行に `e1.g` の値、キューに waitingForKey が入る（#300）。表は変えない。
    // どちらも知らない前の版のアプリに、この DB を開かせないために上げる
    this.version(13).stores({})

    attachVersionHandlers(this)
    // 閉じた後に届いた blocked は、印がないので無視する
    this.on("blocked", () => this.openWatch?.blocked())
  }

  /** 開いている途中の印（開くのが遅ければ案内を出す。#354） */
  private openWatch: DbOpenWatch | null = null

  /** 表を読み書きすると、Dexie が自動で呼ぶ（開くまでの間に何度も呼ばれるので、測っている途中なら始め直さない） */
  override open(): PromiseExtended<Dexie> {
    const watch = (this.openWatch ??= watchDbOpen())
    return this.openAfterWaiting().finally(() => {
      watch.end()
      // 閉じてから開き直していたら、新しい印は残す
      if (this.openWatch === watch) this.openWatch = null
    })
  }

  private openAfterWaiting(): PromiseExtended<Dexie> {
    const waiting = this.beforeOpen?.()
    if (!waiting) return super.open()
    const { closedCount } = this
    return Dexie.Promise.resolve(waiting).then(() => {
      // 待つ間に閉じられた（ログアウトで消したなど）。開くと、空の DB を作り直してしまう
      if (this.closedCount !== closedCount) throw new Dexie.DatabaseClosedError()
      return super.open()
    })
  }

  private closedCount = 0

  override close(options?: { disableAutoOpen: boolean }): void {
    this.closedCount += 1
    this.openWatch?.end()
    this.openWatch = null
    super.close(options)
  }
}

// シングルトンインスタンス（ゲストの DB）
export const db = new ShoppingMemosDB()

// ID生成ユーティリティ
export function generateId(): string {
  return crypto.randomUUID()
}
