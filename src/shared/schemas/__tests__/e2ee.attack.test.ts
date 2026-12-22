import { describe, expect, it } from "vitest"
import { formatRecoveryKey, parseRecoveryKey } from "@/modules/e2ee/domain/crypto/recoveryKey"
import { REQUEST_LIMITS } from "../limits"
import { TEXT_BYTE_LIMITS } from "../e2ee"
import { syncPushOperationSchema } from "../sync"

describe("上限いっぱいの暗号化した値は、push の 1 件の大きさに収まる（#299）", () => {
  const e1 = (maxBytes: number) => `e1.p2147483647.${Buffer.alloc(maxBytes + 28, 1).toString("base64url")}`

  it("名前・メモが上限で、タグが上限件数の商品", () => {
    const patch = {
      name: e1(TEXT_BYTE_LIMITS.itemName),
      memo: e1(TEXT_BYTE_LIMITS.memo),
      quantity: 9999,
      tagIds: Array.from({ length: REQUEST_LIMITS.tagIds }, () => crypto.randomUUID()),
      groupId: null,
    }
    const result = syncPushOperationSchema.safeParse({
      opId: crypto.randomUUID(),
      entity: "item",
      entityId: crypto.randomUUID(),
      type: "create",
      patch,
      clientTime: "2026-01-01T00:00:00.000Z",
    })
    expect(result.success).toBe(true)
  })
})

describe("復旧キーの区切りの打ち方の違い（#299）", () => {
  // macOS・iOS の日本語入力の全角の「−」（U+2212）は、NFKC では ASCII の `-` にならない
  it.each([
    ["全角ハイフンマイナス U+FF0D", "\uff0d"],
    ["マイナス記号 U+2212", "\u2212"],
  ])("区切りが%sでも読める", async (_label, dash) => {
    const secret = Uint8Array.from({ length: 16 }, (_, i) => i)
    const text = await formatRecoveryKey(secret)
    expect(await parseRecoveryKey(text.replaceAll("-", dash))).toEqual(secret)
  })
})
