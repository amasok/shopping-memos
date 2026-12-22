import { type APIRequestContext } from "@playwright/test"
import type { E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import { E2E_ORIGIN } from "../../ports"
import { openRows, sealerFor } from "./e2ee-helpers"

const ORIGIN = E2E_ORIGIN
const TRPC_URL = `${ORIGIN}/api/trpc`
// same-origin 検証が入っても通るよう、ブラウザ相当の Origin を付ける
const HEADERS = { Origin: ORIGIN }

/**
 * tRPC を HTTP で直接呼び出すヘルパー（superjson の非バッチ形式）
 * ログイン済み storageState を持つ APIRequestContext で呼ぶと、そのユーザーとして実行される
 */
async function parse<T>(res: Awaited<ReturnType<APIRequestContext["get"]>>, path: string): Promise<T> {
  // Playwright 1.65 から res.json() は unknown を返すので、tRPC の応答の形を明示する
  const body = (await res.json()) as { error?: unknown; result?: { data: { json: unknown } } } | null
  if (!res.ok() || body?.error) {
    throw new Error(`trpc ${path} failed: ${res.status()} ${JSON.stringify(body?.error ?? body)}`)
  }
  return body!.result!.data.json as T
}

export async function trpcQuery<T>(request: APIRequestContext, path: string, input: unknown): Promise<T> {
  const url = `${TRPC_URL}/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`
  return parse<T>(await request.get(url, { headers: HEADERS }), path)
}

export async function trpcMutation<T>(request: APIRequestContext, path: string, input: unknown): Promise<T> {
  const res = await request.post(`${TRPC_URL}/${path}`, { data: { json: input }, headers: HEADERS })
  return parse<T>(res, path)
}

/** 権限エラー等で失敗することを期待する呼び出し。HTTP ステータスを返す */
export async function trpcMutationStatus(request: APIRequestContext, path: string, input: unknown): Promise<number> {
  const res = await request.post(`${TRPC_URL}/${path}`, { data: { json: input }, headers: HEADERS })
  return res.status()
}

/** sync.pull で返る行（サーバーの行をそのまま。削除済みは deletedAt が入る） */
export type PulledRow = { id: string; name?: string; groupId?: string | null; deletedAt?: string | null; [key: string]: unknown }
export type PulledData = { tags: PulledRow[]; items: PulledRow[]; lists: PulledRow[]; listItems: PulledRow[] }

/**
 * そのユーザーが読めるサーバーのデータを、sync.pull でカーソルなしから全部読む（#62 O11。消した catalog.getItems などの代わり）。
 * deletedAt の入った行（tombstone）も含むので、使う側で除く。暗号化された個人の行の値は解いて返す（#299）
 */
export async function pullAll(request: APIRequestContext): Promise<PulledData> {
  const all: PulledData = { tags: [], items: [], lists: [], listItems: [] }
  let cursor: string | undefined
  for (let page = 0; page < 100; page++) {
    const res = await trpcQuery<{ changes: PulledData; nextCursor: string; hasMore: boolean }>(request, "sync.pull", {
      protocolVersion: 3,
      ...(cursor ? { cursor } : {}),
    })
    for (const key of Object.keys(all) as (keyof PulledData)[]) all[key].push(...res.changes[key])
    if (!res.hasMore) {
      return {
        tags: await openRows(request, "tags", all.tags),
        items: await openRows(request, "items", all.items),
        lists: await openRows(request, "shopping_lists", all.lists),
        listItems: await openRows(request, "list_items", all.listItems),
      }
    }
    cursor = res.nextCursor
  }
  throw new Error("sync.pull が終わらない")
}

/** sync.pull で読んだ、削除されていない商品（groupId を渡すとそのグループ、null なら個人だけ） */
export async function serverItems(request: APIRequestContext, groupId?: string | null): Promise<PulledRow[]> {
  const { items } = await pullAll(request)
  return items.filter((i) => !i.deletedAt && (groupId === undefined || (i.groupId ?? null) === groupId))
}

export type PushOp = { entity: "item" | "tag" | "list" | "listItem"; entityId: string; type: string; patch?: Record<string, unknown> }

const TABLES: Record<PushOp["entity"], E2eeTable> = {
  item: "items",
  tag: "tags",
  list: "shopping_lists",
  listItem: "list_items",
}

/** 個人のデータの操作を sync.push で送り、結果の status を返す。値は暗号化して送る（#299） */
export async function syncPush(
  request: APIRequestContext,
  operations: PushOp[]
): Promise<string[]> {
  const clientTime = new Date().toISOString()
  const seal = await sealerFor(request)
  const sealed = await Promise.all(
    operations.map(async (op) =>
      op.patch ? { ...op, patch: await seal(TABLES[op.entity], op.entityId, op.patch) } : op
    )
  )
  const res = await trpcMutation<{ results: Array<{ status: string }> }>(request, "sync.push", {
    protocolVersion: 3,
    operations: sealed.map((op) => ({ opId: crypto.randomUUID(), clientTime, ...op })),
  })
  return res.results.map((r) => r.status)
}

/** そのユーザーの個人のタグ（catalog.getTags。名前は解いて返す） */
export async function serverTags(request: APIRequestContext): Promise<Array<{ id: string; name: string }>> {
  return openRows(request, "tags", await trpcQuery<Array<{ id: string; name: string }>>(request, "catalog.getTags", {}))
}

type MergeRow = { id: string; [key: string]: unknown }
export type MergeData = { tags: MergeRow[]; items: MergeRow[]; lists: MergeRow[]; listItems: MergeRow[]; history: MergeRow[] }

/** 個人のデータを sync.merge で送る。端末と同じく、値を暗号化して版 3 で送る（#299） */
export async function syncMerge<T>(request: APIRequestContext, data: Partial<MergeData>): Promise<T> {
  const sealRow = await sealerFor(request)
  const seal = (table: E2eeTable, rows: MergeRow[] = []) =>
    Promise.all(rows.map((row) => sealRow(table, row.id, row)))
  return trpcMutation<T>(request, "sync.merge", {
    protocolVersion: 3,
    data: {
      tags: await seal("tags", data.tags),
      items: await seal("items", data.items),
      lists: await seal("shopping_lists", data.lists),
      listItems: await seal("list_items", data.listItems),
      history: data.history ?? [],
    },
  })
}
