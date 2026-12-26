import { quantitySchema, tagIdsSchema } from "@/shared/schemas/limits"
import { z } from "@/shared/schemas/z"
import { defineTool, invalidInput, type McpTool, type McpToolContext } from "./tool"
import {
  GROUP_GUIDE,
  RETRY_GUIDE,
  TAG_NOT_FOUND,
  WRITE_FIELD_ERRORS,
  groupIdSchema,
  memoSchema,
  nameSchema,
  requestIdSchema,
  summarize,
  withWriteRequest,
  type McpWriteDeps,
  type WriteOperation,
} from "./writeRequest"

const MAX_ITEMS = 50
const NAME = "add_items"

const inputSchema = (tagScope: string) =>
  z
    .object({
      request_id: requestIdSchema,
      items: z
        .array(
          z
            .object({
              name: nameSchema("itemName").describe("商品の名前"),
              quantity: quantitySchema.default(1).describe("数量"),
              memo: memoSchema.default(null).describe("メモ"),
              tag_ids: tagIdsSchema
                .default([])
                .describe(`付けるタグの ID。list_items が返した、${tagScope}のタグだけを使える`),
            })
            .strict()
        )
        .min(1)
        .max(MAX_ITEMS)
        .describe("追加する商品"),
    })
    .strict()

const schema = inputSchema("個人")
const groupSchema = inputSchema("同じ範囲（個人か、選んだグループ）").extend({ group_id: groupIdSchema }).strict()

const fieldErrors = {
  request_id: WRITE_FIELD_ERRORS.request_id,
  items: `items は 1〜${MAX_ITEMS} 件の配列で、中身は name・quantity・memo・tag_ids だけにしてください。`,
  "items.name": WRITE_FIELD_ERRORS.name,
  "items.quantity": WRITE_FIELD_ERRORS.quantity,
  "items.memo": WRITE_FIELD_ERRORS.memo,
  "items.tag_ids": WRITE_FIELD_ERRORS.tag_ids,
}

function addItems(deps: McpWriteDeps, input: z.output<typeof groupSchema>, context: McpToolContext) {
  const tagIds = [...new Set(input.items.flatMap(({ tag_ids }) => tag_ids))]
  return withWriteRequest(deps, context, { tool: NAME, input, tagIds }, async (request) => {
    const rows = await Promise.all(
      input.items.map(async (item, i) => ({
        item,
        opId: await request.idFor("operation", i),
        id: await request.idFor("item", i),
      }))
    )
    const recorded = await request.recorded(rows.map(({ opId }) => opId))
    if (recorded.size === 0) {
      const wrong = input.items.flatMap(({ tag_ids }, i) => (request.hasTags(tag_ids) ? [] : [i + 1]))
      if (wrong.length > 0) return invalidInput(`items の ${wrong.join("・")} 番目の tag_ids に、${TAG_NOT_FOUND}`)
    }

    const operations = await Promise.all(
      rows
        .filter(({ opId }) => !recorded.has(opId))
        .map(
          async ({ item, opId, id }): Promise<WriteOperation> => ({
            opId,
            entity: "item",
            entityId: id,
            type: "create",
            patch: {
              name: await request.seal({ table: "items", column: "name", rowId: id }, item.name),
              quantity: item.quantity,
              memo: await request.sealOrNull({ table: "items", column: "memo", rowId: id }, item.memo),
              tagIds: item.tag_ids,
              ...request.groupField,
            },
          })
        )
    )
    const written = await request.push(operations, { kind: "mcp_items_added", itemCount: operations.length })
    const outcomes = new Map([...recorded, ...written])
    const items = rows.map(({ opId, id }) => ({ id, ...outcomes.get(opId)! }))
    return summarize(request, items, { items })
  })
}

const LIMITS_GUIDE =
  "要求の全体は 256KB まで（長いメモが多いときは分ける）。1 件でも入力が合わなければ、何も追加しない。同じ名前の商品があっても、別の商品として増える。" +
  `items には、入力と同じ順で、できた商品の ID と結果を返す。${RETRY_GUIDE}`

/** `add_items`: 商品の追加（#304 の design の D4）。groups を許したトークンには、グループを選べる形を見せる（#428） */
export function createAddItemsTool(deps: McpWriteDeps): McpTool {
  const common = {
    name: NAME,
    scope: "write",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  } as const
  return {
    ...defineTool({
      ...common,
      description:
        `買い物メモに、利用者の個人の商品（買いたいもの）を ${MAX_ITEMS} 件まで追加する。グループには追加しない。` + LIMITS_GUIDE,
      schema,
      fieldErrors,
      run: (input, context) => addItems(deps, input, context),
    }),
    withGroups: defineTool({
      ...common,
      description: `買い物メモに、商品（買いたいもの）を ${MAX_ITEMS} 件まで追加する。` + GROUP_GUIDE + LIMITS_GUIDE,
      schema: groupSchema,
      fieldErrors: { ...fieldErrors, group_id: WRITE_FIELD_ERRORS.group_id },
      run: (input, context) => addItems(deps, input, context),
    }),
  }
}
