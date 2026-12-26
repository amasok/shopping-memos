import type { ShoppingMemosDB } from "@/lib/db"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { sealNameOf } from "@/modules/e2ee/application/client/groupHandover"
import { GroupKeyWaitingError, type GroupKeyView } from "@/modules/e2ee/application/client/groupKeyring"
import { hideEncrypted } from "@/modules/e2ee/application/client/recordCipher"
import { readableText } from "@/modules/e2ee/application/client/readableText"
import { encryptValue, type GroupValueKey, type PlainText, type SealedValue, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { E2EE_COLUMNS, UNREADABLE_TEXT, type E2eeCell, type E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import { E1_PREFIX, isPersonalEnvelope, parseE1Envelope } from "@/shared/schemas/e2ee"

/**
 * ユーザー DB の行の値（`e1.`）の読み書き（#299 の段階 4。design-local.md。グループの行は #300）
 *
 * - 解く鍵は、行のスコープで決める。グループの行は、そのグループの鍵の値（`e1.g`）だけを解く。個人の行は、個人の鍵の値と、
 *   もうないグループの鍵の値だけを解く（サーバーが行のスコープを付け替えても、別のスコープに写せないように）
 * - 解いた値はメモリに持つ（1000 件を毎回解くと、遅い端末で 100ms を超えるため）。鍵ごとに持ち、鍵を捨てれば一緒に消える
 * - IndexedDB のトランザクションの中で WebCrypto を待つと、トランザクションが閉じる。書き込みは WritePlan を通し、
 *   暗号の処理が要ると分かったら取り消して、外で済ませてから最初からやり直す
 */

export type LocalTableName = "items" | "tags" | "lists" | "listItems"

/** 端末のテーブルの、暗号化した値の置き場所のテーブル（SQL の名前） */
export const E2EE_TABLE_OF_ROWS: Record<LocalTableName, E2eeTable> = {
  items: "items",
  tags: "tags",
  lists: "shopping_lists",
  listItems: "list_items",
}

type StoredRow = { id: string }

/** 端末の DB を読むときに要るもの（LocalStore の一部） */
export interface LocalReader {
  db: ShoppingMemosDB
  /** ログイン中のユーザー DB か。ゲストの DB の値は平文なので、そのまま読む */
  queue: boolean
  /** 開いている個人の鍵（閉じていれば null） */
  openKey?: () => ValueKey | null
  /** グループの鍵束（#300）。なければ、グループの鍵の値は「（読めない値）」になる */
  groupKeys?: () => GroupKeyView
}

/** 行を解くときに使う、グループの鍵束の面 */
export type OpeningGroupKeys = Pick<GroupKeyView, "isReady" | "keyOf" | "goneKey">

/** 行を解くときに使う鍵 */
export interface RowKeys {
  personal: ValueKey | null
  groups: OpeningGroupKeys | null
}

export const rowKeysOf = (reader: Pick<LocalReader, "openKey" | "groupKeys">): RowKeys => ({
  personal: reader.openKey?.() ?? null,
  groups: reader.groupKeys?.() ?? null,
})

/** 行のグループの ID（個人の行なら空） */
export type GroupOf<T> = (row: T) => string | null | undefined

// ---- 解いた値 ----

type CellKey = ValueKey | GroupValueKey

interface OpenJob {
  key: CellKey
  cell: E2eeCell
  value: string
}

const openedValues = new WeakMap<CellKey["key"], Map<string, PlainText>>()

function openedOf({ key }: CellKey): Map<string, PlainText> {
  let values = openedValues.get(key)
  if (!values) {
    values = new Map()
    openedValues.set(key, values)
  }
  return values
}

const memoKey = ({ table, column, rowId }: E2eeCell, value: string) => `${table}:${column}:${rowId}:${value}`

/** 解いてメモリに入れる。解けない値は「（読めない値）」になる */
async function runJobs(jobs: readonly OpenJob[]): Promise<void> {
  await Promise.all(
    jobs.map(async ({ key, cell, value }) => {
      openedOf(key).set(memoKey(cell, value), await readableText(value, cell, key))
    })
  )
}

/** `e1.` の値を解く鍵。行のスコープに合わない・持っていない鍵の値なら null。鍵が閉じていれば KeyClosedError */
function keyFor({ personal, groups }: RowKeys, groupId: string | null | undefined, value: string): CellKey | null {
  const envelope = parseE1Envelope(value)
  if (groupId) {
    if (envelope?.scope !== "group" || !groups) return null
    if (!groups.isReady()) throw new KeyClosedError()
    return groups.keyOf(groupId, envelope.keyId)
  }
  if (!personal) throw new KeyClosedError()
  if (envelope?.scope !== "group") return personal
  if (!groups) return null
  if (!groups.isReady()) throw new KeyClosedError()
  return groups.goneKey(envelope.keyId)
}

/** 1 つのテーブルの行の `e1.` を、メモリにある値に置き換える。まだ解いていない値は jobs に足す */
function openRow<T extends StoredRow>(
  keys: RowKeys,
  table: E2eeTable,
  groupId: string | null | undefined,
  row: T,
  jobs: OpenJob[]
): T {
  let opened: Record<string, unknown> | null = null
  for (const column of E2EE_COLUMNS[table]) {
    const value = (row as Record<string, unknown>)[column]
    if (typeof value !== "string" || !value.startsWith(E1_PREFIX)) continue
    opened ??= { ...row }
    opened[column] = UNREADABLE_TEXT
    const key = keyFor(keys, groupId, value)
    if (!key) continue
    const cell = { table, column, rowId: row.id } as E2eeCell
    const plain = openedOf(key).get(memoKey(cell, value))
    if (plain === undefined) jobs.push({ key, cell, value })
    else opened[column] = plain
  }
  return (opened ?? row) as T
}

function openAll<T extends StoredRow>(
  keys: RowKeys,
  table: E2eeTable,
  rows: readonly T[],
  groupOf: GroupOf<T>,
  jobs: OpenJob[]
): T[] {
  return rows.map((row) => openRow(keys, table, groupOf(row), row, jobs))
}

async function openWith<T extends StoredRow>(
  keys: RowKeys,
  table: E2eeTable,
  rows: readonly T[],
  groupOf: GroupOf<T>
): Promise<T[]> {
  const jobs: OpenJob[] = []
  const opened = openAll(keys, table, rows, groupOf, jobs)
  if (jobs.length === 0) return opened
  await runJobs(jobs)
  return openAll(keys, table, rows, groupOf, [])
}

const ownGroup = (row: object) => (row as { groupId?: string }).groupId

type GroupRow = { groupId?: string | null }

/**
 * リストの商品のグループの ID（個人の行なら空）。親のリストで決め、自分の groupId は、親が端末にないときだけ見る（サーバーと同じ）。
 * どの鍵で読み書きするかを決めるので、親が個人のリストなら、自分の groupId があっても空にする
 */
export function entryGroupId(entry: GroupRow, list: GroupRow | undefined): string | undefined {
  return (list ?? entry).groupId || undefined
}

/** リストの商品のグループを、親のリストで決める（entryGroupId）。DB を読むので、解く前に呼ぶ */
export async function entryGroups(
  db: ShoppingMemosDB,
  entries: readonly { listId: string }[]
): Promise<GroupOf<{ listId: string } & GroupRow>> {
  const lists = await db.lists.bulkGet([...new Set(entries.map((entry) => entry.listId))])
  const listOf = new Map(lists.flatMap((list) => (list ? [[list.id, list] as const] : [])))
  return (entry) => entryGroupId(entry, listOf.get(entry.listId))
}

/**
 * 端末の行を読める形にする。DB を読み終えてから呼ぶ（この後に DB を読むと、useLiveQuery が見張れない）。
 * 鍵が閉じていて読めない行があれば KeyClosedError。解けない値は「（読めない値）」
 */
export async function openRows<T extends StoredRow>(
  reader: LocalReader,
  name: LocalTableName,
  rows: T[],
  groupOf: GroupOf<T> = ownGroup
): Promise<T[]> {
  return reader.queue ? openWith(rowKeysOf(reader), E2EE_TABLE_OF_ROWS[name], rows, groupOf) : rows
}

/**
 * 個人の行だけを読める形にする。鍵がなければ、`e1.` は「（読めない値）」にする（作り直しの写し用）。
 * groups は、もうないグループの鍵の値を解くための鍵束
 */
export async function openPersonalRows<T extends StoredRow>(
  key: ValueKey | null,
  name: LocalTableName,
  rows: readonly T[],
  groups: OpeningGroupKeys | null = null
): Promise<T[]> {
  const table = E2EE_TABLE_OF_ROWS[name]
  if (!key) return rows.map((row) => hideEncrypted(table, row as T & Record<string, unknown>))
  return openWith({ personal: key, groups: groups?.isReady() ? groups : null }, table, rows, () => null)
}

/** 1 つの値を読める形にする。鍵がない・閉じている・スコープに合わない値は「（読めない値）」 */
export async function openText(
  { personal, groups }: RowKeys,
  groupId: string | null | undefined,
  cell: E2eeCell,
  value: string
): Promise<string> {
  if (!value.startsWith(E1_PREFIX)) return value
  if (!groupId && !personal) return UNREADABLE_TEXT
  return readableText(value, cell, keyFor({ personal, groups: groups?.isReady() ? groups : null }, groupId, value))
}

/** グループの名前を読める形にする（#300）。鍵がない・閉じている間と、切り替え済みのグループの平文は「（読めない値）」 */
export async function openGroupNames<T extends StoredRow & { name: string }>(
  groups: GroupKeyView | null | undefined,
  rows: readonly T[]
): Promise<T[]> {
  const opened = await openWith(
    { personal: null, groups: groups?.isReady() ? groups : null },
    "groups",
    rows,
    (row) => row.id
  )
  return opened.map((row, index) =>
    groups?.isEncrypted(row.id) && !rows[index].name.startsWith(E1_PREFIX) ? { ...row, name: UNREADABLE_TEXT } : row
  )
}

/**
 * グループの値を暗号化する今の鍵（#300）。平文のグループなら null。暗号化したグループと知っていて鍵を使えないときは
 * 例外を投げる（平文を端末にもキューにも入れず、送りもしない）
 */
export function groupSealingKey(groups: GroupKeyView | null | undefined, groupId: string): GroupValueKey | null {
  if (!groups || groups.isPlain(groupId)) return null
  const key = groups.currentKey(groupId)
  if (key) return key
  throw groups.isReady() ? new GroupKeyWaitingError() : new KeyClosedError()
}

/** サーバーに送るグループの名前。暗号化したグループなら今の鍵で `e1.g` にする */
export async function sealGroupName(
  groups: GroupKeyView | null | undefined,
  groupId: string,
  name: string
): Promise<string> {
  const key = groupSealingKey(groups, groupId)
  return key ? sealNameOf(groupId, key, name) : name
}

// ---- 書き込み ----

/** 暗号の処理が要るので、トランザクションを取り消す（WritePlan.run がやり直す） */
class CryptoNeeded extends Error {
  constructor() {
    super("暗号の処理が要ります")
    this.name = "CryptoNeeded"
  }
}

interface SealJob {
  key: CellKey
  cell: E2eeCell
  value: string
}

/** その鍵で暗号化した値の形か（もう一度は包まない） */
function isSealedBy(key: CellKey, value: string): boolean {
  if (!("keyId" in key)) return isPersonalEnvelope(value)
  const envelope = parseE1Envelope(value)
  return envelope?.scope === "group" && envelope.keyId === key.keyId
}

/** ほかのタブの書き込みと重なり続けても、いつかは諦める回数 */
const MAX_ATTEMPTS = 50

/**
 * 1 つの書き込みの、やり直しをまたいで持つもの。
 * 解く値は、結果で次にすることが変わるので、足りなければすぐに取り消す。暗号化する値は、仮の値で最後まで進めて、
 * 足りない分をまとめてから取り消す（取り消すので、仮の値は残らない）
 */
export class WritePlan {
  private personalKey: ValueKey | null = null
  /** 鍵ごとの、暗号化した値 */
  private readonly sealed = new Map<CellKey["key"], Map<string, SealedValue>>()
  private openJobs: OpenJob[] = []
  private sealJobs: SealJob[] = []
  private readonly ids: string[] = []
  private idCount = 0

  /**
   * attempt（1 つのトランザクション）を、暗号の処理が足りるまでやり直す。
   * attempt は DB を読み直すので、書く値は、書くときの行から決まる
   */
  async run<T>(attempt: () => PromiseLike<T>): Promise<T> {
    for (let count = 1; ; count++) {
      this.openJobs = []
      this.sealJobs = []
      this.idCount = 0
      this.personalKey = null
      try {
        return await attempt()
      } catch (error) {
        if (!(error instanceof CryptoNeeded) || count >= MAX_ATTEMPTS) throw error
      }
      await this.prepare()
    }
  }

  /** この書き込みで作る行の ID。値は行の ID と結び付けて暗号化するので、やり直しても同じ ID を返す */
  nextId(): string {
    return (this.ids[this.idCount++] ??= crypto.randomUUID())
  }

  /** 個人の値を暗号化した鍵（していなければ null） */
  get sealedWith(): ValueKey | null {
    return this.personalKey
  }

  /** 行を読める形にする（トランザクションの中で呼ぶ） */
  open<T extends StoredRow>(
    keys: RowKeys,
    name: LocalTableName,
    rows: readonly T[],
    groupOf: GroupOf<T> = ownGroup
  ): T[] {
    const opened = openAll(keys, E2EE_TABLE_OF_ROWS[name], rows, groupOf, this.openJobs)
    if (this.openJobs.length > 0) throw new CryptoNeeded()
    return opened
  }

  /** 暗号化する列の平文を `e1.` にする（トランザクションの中で呼ぶ。最後に assertSealed を呼ぶ） */
  seal<T extends Record<string, unknown>>(key: CellKey, name: LocalTableName, rowId: string, values: T): T {
    if (!("keyId" in key)) this.personalKey = key
    const table = E2EE_TABLE_OF_ROWS[name]
    const result: Record<string, unknown> = { ...values }
    for (const column of E2EE_COLUMNS[table]) {
      const value = values[column]
      if (typeof value !== "string" || isSealedBy(key, value)) continue
      const cell = { table, column, rowId } as E2eeCell
      const sealed = this.sealed.get(key.key)?.get(memoKey(cell, value))
      if (sealed === undefined) this.sealJobs.push({ key, cell, value })
      result[column] = sealed ?? ""
    }
    return result as T
  }

  /** 仮の値を書いていたら取り消す（トランザクションの終わりに呼ぶ） */
  assertSealed(): void {
    if (this.sealJobs.length > 0) throw new CryptoNeeded()
  }

  /** 足りなかった暗号の処理を、トランザクションの外で済ませる */
  private async prepare(): Promise<void> {
    const { openJobs, sealJobs } = this
    await runJobs(openJobs)
    await Promise.all(
      sealJobs.map(async ({ key, cell, value }) => {
        const sealed = await encryptValue(key, cell, value)
        const values = this.sealed.get(key.key) ?? new Map<string, SealedValue>()
        this.sealed.set(key.key, values.set(memoKey(cell, value), sealed))
      })
    )
  }
}
