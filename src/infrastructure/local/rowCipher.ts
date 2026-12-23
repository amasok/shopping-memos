import type { ShoppingMemosDB } from "@/lib/db"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { hideEncrypted, sealRecord } from "@/modules/e2ee/application/client/recordCipher"
import { readableText } from "@/modules/e2ee/application/client/readableText"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import { E2EE_COLUMNS, UNREADABLE_TEXT, type E2eeCell, type E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import { E1_PREFIX, isPersonalEnvelope } from "@/shared/schemas/e2ee"

/**
 * ユーザー DB の個人の行の値（`e1.`）の読み書き（#299 の段階 4。design-local.md）
 *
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
}

// ---- 解いた値 ----

interface OpenJob {
  key: ValueKey
  cell: E2eeCell
  value: string
}

const openedValues = new WeakMap<CryptoKey, Map<string, string>>()

function openedOf(key: ValueKey): Map<string, string> {
  let values = openedValues.get(key.key)
  if (!values) {
    values = new Map()
    openedValues.set(key.key, values)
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

/** 個人の行の `e1.` を、メモリにある値に置き換える。まだ解いていない値は jobs に足す */
function openRow<T extends StoredRow>(key: ValueKey | null, name: LocalTableName, row: T, jobs: OpenJob[]): T {
  const table = E2EE_TABLE_OF_ROWS[name]
  let opened: Record<string, unknown> | null = null
  for (const column of E2EE_COLUMNS[table]) {
    const value = (row as Record<string, unknown>)[column]
    if (typeof value !== "string" || !value.startsWith(E1_PREFIX)) continue
    if (!key) throw new KeyClosedError()
    const cell = { table, column, rowId: row.id } as E2eeCell
    const plain = openedOf(key).get(memoKey(cell, value))
    if (plain === undefined) jobs.push({ key, cell, value })
    opened ??= { ...row }
    opened[column] = plain ?? UNREADABLE_TEXT
  }
  return (opened ?? row) as T
}

function openAll<T extends StoredRow>(
  key: ValueKey | null,
  name: LocalTableName,
  rows: readonly T[],
  isPersonal: (row: T) => boolean,
  jobs: OpenJob[]
): T[] {
  // グループの行の `e1.` は解かない（個人の行にグループを付けて返されても、解いた値を平文で送り返さないため）
  return rows.map((row) =>
    isPersonal(row) ? openRow(key, name, row, jobs) : hideEncrypted(E2EE_TABLE_OF_ROWS[name], row as T & Record<string, unknown>)
  )
}

const hasNoGroup = (row: object) => !(row as { groupId?: string }).groupId

/** リストの商品が個人の行かを、親のリストで決める（親がなければ自分の groupId）。DB を読むので、解く前に呼ぶ */
export async function personalEntryCheck(
  db: ShoppingMemosDB,
  entries: readonly { listId: string }[]
): Promise<(entry: { listId: string }) => boolean> {
  const lists = await db.lists.bulkGet([...new Set(entries.map((entry) => entry.listId))])
  const listOf = new Map(lists.flatMap((list) => (list ? [[list.id, list] as const] : [])))
  return (entry) => hasNoGroup(listOf.get(entry.listId) ?? entry)
}

/**
 * 端末の行を読める形にする。DB を読み終えてから呼ぶ（この後に DB を読むと、useLiveQuery が見張れない）。
 * 鍵が閉じていて読めない行があれば KeyClosedError。解けない値は「（読めない値）」
 */
export async function openRows<T extends StoredRow>(
  reader: LocalReader,
  name: LocalTableName,
  rows: T[],
  isPersonal: (row: T) => boolean = hasNoGroup
): Promise<T[]> {
  if (!reader.queue) return rows
  const key = reader.openKey?.() ?? null
  const jobs: OpenJob[] = []
  const opened = openAll(key, name, rows, isPersonal, jobs)
  if (jobs.length === 0) return opened
  await runJobs(jobs)
  return openAll(key, name, rows, isPersonal, [])
}

/** 個人の行だけを読める形にする。鍵がなければ、`e1.` は「（読めない値）」にする（作り直しの写し用） */
export async function openPersonalRows<T extends StoredRow>(
  key: ValueKey | null,
  name: LocalTableName,
  rows: readonly T[]
): Promise<T[]> {
  if (!key) return rows.map((row) => hideEncrypted(E2EE_TABLE_OF_ROWS[name], row as T & Record<string, unknown>))
  const jobs: OpenJob[] = []
  const opened = openAll(key, name, rows, () => true, jobs)
  if (jobs.length === 0) return opened
  await runJobs(jobs)
  return openAll(key, name, rows, () => true, [])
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
  table: E2eeTable
  column: string
  rowId: string
  value: string
}

const sealId = ({ table, column, rowId, value }: SealJob) => `${table}:${column}:${rowId}:${value}`

/** ほかのタブの書き込みと重なり続けても、いつかは諦める回数 */
const MAX_ATTEMPTS = 50

/**
 * 1 つの書き込みの、やり直しをまたいで持つもの。
 * 解く値は、結果で次にすることが変わるので、足りなければすぐに取り消す。暗号化する値は、仮の値で最後まで進めて、
 * 足りない分をまとめてから取り消す（取り消すので、仮の値は残らない）
 */
export class WritePlan {
  private key: ValueKey | null = null
  private readonly sealed = new Map<string, string>()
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

  /** 値を暗号化した鍵（していなければ null） */
  get sealedWith(): ValueKey | null {
    return this.key
  }

  /** 行を読める形にする（トランザクションの中で呼ぶ） */
  open<T extends StoredRow>(
    key: ValueKey | null,
    name: LocalTableName,
    rows: readonly T[],
    isPersonal: (row: T) => boolean = hasNoGroup
  ): T[] {
    const opened = openAll(key, name, rows, isPersonal, this.openJobs)
    if (this.openJobs.length > 0) throw new CryptoNeeded()
    return opened
  }

  /** 暗号化する列の平文を `e1.` にする（トランザクションの中で呼ぶ。最後に assertSealed を呼ぶ） */
  seal<T extends Record<string, unknown>>(key: ValueKey, name: LocalTableName, rowId: string, values: T): T {
    if (this.key?.key !== key.key) this.sealed.clear()
    this.key = key
    const table = E2EE_TABLE_OF_ROWS[name]
    const result: Record<string, unknown> = { ...values }
    for (const column of E2EE_COLUMNS[table]) {
      const value = values[column]
      if (typeof value !== "string" || isPersonalEnvelope(value)) continue
      const job = { table, column, rowId, value }
      const sealed = this.sealed.get(sealId(job))
      if (sealed === undefined) this.sealJobs.push(job)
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
    const { key, openJobs, sealJobs } = this
    await runJobs(openJobs)
    if (!key) return
    await Promise.all(
      sealJobs.map(async (job) => {
        const values = await sealRecord(key, job.table, job.rowId, { [job.column]: job.value })
        this.sealed.set(sealId(job), String(values[job.column]))
      })
    )
  }
}
