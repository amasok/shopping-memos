import { snapshotListItem } from "@/modules/shopping/domain/services/snapshot"
import { idSchema } from "@/shared/schemas/common"
import { z } from "@/shared/schemas/z"
import { defineTool, type McpTool, type McpToolContext } from "./tool"
import {
  GROUP_GUIDE,
  RETRY_GUIDE,
  WRITE_FIELD_ERRORS,
  groupIdSchema,
  isWritten,
  itemsNotFound,
  nameSchema,
  requestIdSchema,
  summarize,
  withWriteRequest,
  type McpWriteDeps,
  type OpenedItem,
  type WriteOperation,
  type WriteOutcome,
  type WriteRequest,
} from "./writeRequest"

const NAME = "create_shopping_list"
/** 1 件ごとに 1 つのトランザクションになるので、関数の 60 秒に収まる数にする */
export const MAX_LIST_ITEMS = 100

const schema = z
  .object({
    request_id: requestIdSchema,
    name: nameSchema("listName").describe("リストの名前。店の名前など"),
    item_ids: z
      .array(idSchema)
      .min(1)
      .max(MAX_LIST_ITEMS)
      .transform((ids) => [...new Set(ids)])
      .describe("リストに入れる商品の ID。list_items が返したもの"),
  })
  .strict()
const groupSchema = schema.extend({ group_id: groupIdSchema }).strict()

const fieldErrors = {
  request_id: WRITE_FIELD_ERRORS.request_id,
  name: WRITE_FIELD_ERRORS.name,
  item_ids: `item_ids は、list_items が返した商品の ID の配列（1〜${MAX_LIST_ITEMS} 件）にしてください。`,
}

/** リストに入れる 1 件。item は使えなければ null */
interface Entry {
  itemId: string
  opId: string
  id: string
  item: OpenedItem | null
}

async function entryOperation(request: WriteRequest, listId: string, { id, opId, item }: Entry & { item: OpenedItem }) {
  const snapshot = snapshotListItem(item, { id: listId, groupId: request.groupId }, id)
  return {
    opId,
    entity: "listItem",
    entityId: id,
    type: "create",
    patch: {
      listId,
      name: await request.seal({ table: "list_items", column: "name", rowId: id }, snapshot.name),
      quantity: snapshot.quantity,
      memo: await request.sealOrNull({ table: "list_items", column: "memo", rowId: id }, snapshot.memo),
      tagIds: snapshot.tagIds,
      checked: false,
    },
  } satisfies WriteOperation
}

const EMPTY_LIST =
  "商品がすべて使えなくなったので、空のリストだけができています。要らなければアプリで消すよう、利用者に伝えてください。"

/** 書けた数と、書けなかった商品をまとめる。outcomes にない商品は、続きで飛ばしたもの */
function report(
  request: WriteRequest,
  listId: string,
  entries: readonly Entry[],
  listOutcome: WriteOutcome,
  outcomes: Map<string, WriteOutcome>
) {
  const results = entries.map(({ itemId, opId }) => ({ itemId, outcome: outcomes.get(opId) }))
  const idsOf = (status: WriteOutcome["status"]) =>
    results.filter(({ outcome }) => outcome?.status === status).map(({ itemId }) => itemId)
  const isEmpty = results.every(({ outcome }) => outcome === undefined)
  return summarize(
    request,
    // リストだけ書けたときも、「何も書けなかった」とはまとめない
    [
      ...(isWritten(listOutcome) ? [{ status: "done" } as const] : []),
      ...results.flatMap(({ outcome }) => outcome ?? []),
    ],
    {
      ...(isEmpty && { note: EMPTY_LIST }),
      list_id: listId,
      written_count: results.filter(({ outcome }) => outcome && isWritten(outcome)).length,
      pending_item_ids: idsOf("pending"),
      failed_items: results.flatMap(({ itemId, outcome }) =>
        outcome?.status === "failed" ? [{ id: itemId, reason: outcome.reason }] : []
      ),
      skipped_item_ids: results.filter(({ outcome }) => !outcome).map(({ itemId }) => itemId),
    },
    "入れたい商品の全部を、新しい request_id で呼んでください（リストに後から足す道具はありません）。書けた分のリストが残っていれば、要らないときはアプリで消すよう、利用者に伝えてください。"
  )
}

function createList(deps: McpWriteDeps, input: z.output<typeof groupSchema>, context: McpToolContext) {
  return withWriteRequest(deps, context, { tool: NAME, input, itemIds: input.item_ids }, async (request) => {
    const listId = await request.idFor("list")
    const listOpId = await request.idFor("list-operation")
    const entries: Entry[] = await Promise.all(
      input.item_ids.map(async (itemId, i) => ({
        itemId,
        opId: await request.idFor("entry-operation", i),
        id: await request.idFor("entry", i),
        item: await request.openItem(itemId),
      }))
    )
    const recorded = await request.recorded([listOpId, ...entries.map(({ opId }) => opId)])
    // 続きなら、使えなくなった商品は飛ばして、残りを書く
    const unusable = entries.filter(({ item }) => item === null)
    if (recorded.size === 0 && unusable.length > 0) return itemsNotFound(unusable.map(({ itemId }) => itemId))

    const listOutcome =
      recorded.get(listOpId) ??
      (
        await request.push(
          [
            {
              opId: listOpId,
              entity: "list",
              entityId: listId,
              type: "create",
              patch: {
                name: await request.seal({ table: "shopping_lists", column: "name", rowId: listId }, input.name),
                ...request.groupField,
              },
            },
          ],
          // 数えるのはリストだけ。中の商品を書くときは残さない
          { kind: "mcp_list_created", itemCount: 1 }
        )
      ).get(listOpId)!
    // リストができていなければ、商品は書かない
    if (!isWritten(listOutcome)) {
      return report(request, listId, entries, listOutcome, new Map(entries.map(({ opId }) => [opId, listOutcome])))
    }

    const operations = await Promise.all(
      entries.flatMap((entry) =>
        entry.item && !recorded.has(entry.opId) ? [entryOperation(request, listId, { ...entry, item: entry.item })] : []
      )
    )
    const written = await request.push(operations)
    return report(request, listId, entries, listOutcome, new Map([...recorded, ...written]))
  })
}

const LIMITS_GUIDE =
  "商品の名前・数量・メモ・タグがリストに写る。使えない商品が 1 つでもあれば、リストを作らずに not_found_ids を返す。" +
  "作ったリストを変えたり消したりする道具はない。商品がほかの進行中のリストにあるか（list_items の in_active_list）は、先に確かめること。" +
  `written_count は書けた商品の数、skipped_item_ids は呼び直すまでの間に使えなくなって入れなかった商品。${RETRY_GUIDE}`

/**
 * `create_shopping_list`: 選んだ商品から、進行中のリストを作る（#304 の design の D4）。
 * groups を許したトークンには、グループを選べる形を見せる（#428）
 */
export function createShoppingListTool(deps: McpWriteDeps): McpTool {
  const common = {
    name: NAME,
    scope: "write",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  } as const
  return {
    ...defineTool({
      ...common,
      description:
        `買い物メモに、利用者の個人の商品を ${MAX_LIST_ITEMS} 件まで選んで、進行中の買い物リストを作る。` + LIMITS_GUIDE,
      schema,
      fieldErrors,
      run: (input, context) => createList(deps, input, context),
    }),
    withGroups: defineTool({
      ...common,
      description:
        `買い物メモに、商品を ${MAX_LIST_ITEMS} 件まで選んで、進行中の買い物リストを作る。` +
        GROUP_GUIDE +
        "リストも、同じ範囲にできる。" +
        LIMITS_GUIDE,
      schema: groupSchema,
      fieldErrors: { ...fieldErrors, group_id: WRITE_FIELD_ERRORS.group_id },
      run: (input, context) => createList(deps, input, context),
    }),
  }
}
