import { type APIRequestContext } from "@playwright/test"
import { E2E_ORIGIN } from "../../ports"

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
 * deletedAt の入った行（tombstone）も含むので、使う側で除く
 */
export async function pullAll(request: APIRequestContext): Promise<PulledData> {
  const all: PulledData = { tags: [], items: [], lists: [], listItems: [] }
  let cursor: string | undefined
  for (let page = 0; page < 100; page++) {
    const res = await trpcQuery<{ changes: PulledData; nextCursor: string; hasMore: boolean }>(request, "sync.pull", {
      protocolVersion: 2,
      ...(cursor ? { cursor } : {}),
    })
    for (const key of Object.keys(all) as (keyof PulledData)[]) all[key].push(...res.changes[key])
    if (!res.hasMore) return all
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

/** sync.push で操作を送り、結果の status を返す（#62 O11。消した catalog.createItem などの代わり） */
export async function syncPush(
  request: APIRequestContext,
  operations: PushOp[],
  protocolVersion = 2
): Promise<string[]> {
  const clientTime = new Date().toISOString()
  const res = await trpcMutation<{ results: Array<{ status: string }> }>(request, "sync.push", {
    protocolVersion,
    operations: operations.map((op) => ({ opId: crypto.randomUUID(), clientTime, ...op })),
  })
  return res.results.map((r) => r.status)
}
