import { describe, expect, it } from "vitest"
import {
  encryptedTextSchema,
  isWithinEncryptedTextLimit,
  keyWrapSchema,
  parseE1Envelope,
  parsePersonalEnvelope,
} from "../e2ee"
import { parseMergeData } from "../sync"

/** `e1.` の値の形の境界と、グループの鍵の値（`e1.g`）の入口の大きさの検証（#300 の 1.2・1.5） */

const body = (bytes: number) => Buffer.alloc(bytes, 7).toString("base64url")
const ID = "AAAAAAAAAAAAAAA1"
const G = `e1.g${ID}.${body(40)}`
const UUID = "22222222-2222-4222-8222-222222222222"
const NOW = "2026-01-01T00:00:00.000Z"

describe("parseE1Envelope の g の境界", () => {
  it("鍵の ID は 16 文字の base64url、本体は 28 バイト以上", () => {
    expect(parseE1Envelope(`e1.g-_-_-_-_-_-_-_-_.${body(28)}`)).toEqual({
      scope: "group",
      keyId: "-_-_-_-_-_-_-_-_",
      bodyBytes: 28,
    })
  })

  it.each([
    ["15 文字の ID", `e1.g${ID.slice(1)}.${body(40)}`],
    ["17 文字の ID", `e1.g${ID}A.${body(40)}`],
    ["ID なし", `e1.g.${body(40)}`],
    ["ID の区切りの文字", `e1.gAAAAAAAAAAAAAAA:.${body(40)}`],
    ["本体が 27 バイト", `e1.g${ID}.${body(27)}`],
    ["本体なし", `e1.g${ID}.`],
    ["余りのビット", `e1.g${ID}.${body(28).slice(0, -1)}B`],
    ["末尾の改行", `${G}\n`],
    ["大文字の印", `e1.G${ID}.${body(40)}`],
    ["印の重なり", `e1.p1g${ID}.${body(40)}`],
    ["点の多い形", `${G}.${body(40)}`],
  ])("%sは読まない", (_, value) => {
    expect(parseE1Envelope(value)).toBeNull()
  })

  it("個人の値の読み手は、ID が数字の g でも個人の値とみなさない", () => {
    expect(parsePersonalEnvelope(`e1.g1111111111111111.${body(40)}`)).toBeNull()
  })
})

describe("入口の大きさと形の検証", () => {
  it("e1.g の値は、個人の鍵の値と同じ大きさまで通す（書いてよいかは e2eeRules が決める）", () => {
    // 40 バイトの本体 = 12 バイトの平文
    expect(isWithinEncryptedTextLimit(G, 12)).toBe(true)
    expect(isWithinEncryptedTextLimit(G, 11)).toBe(false)
    expect(encryptedTextSchema(12).safeParse(G).success).toBe(true)
    expect(encryptedTextSchema(11).safeParse(G).success).toBe(false)
    expect(keyWrapSchema.safeParse(G).success).toBe(false)
  })

  it.each(["items", "tags", "lists", "listItems", "history"] as const)("sync.merge の %s は、大きすぎる e1.g を取り込まない", (entity) => {
    const G = `e1.g${ID}.${body(10_000)}`
    const base = { id: UUID, createdAt: NOW, tagIds: [], quantity: 1, listId: UUID, checked: false }
    const rows = {
      items: [{ ...base, name: "a", memo: G }, { ...base, name: G }],
      tags: [{ ...base, name: G }],
      lists: [{ ...base, name: G, status: "completed" }, { ...base, name: "a", status: "completed", location: G }],
      listItems: [{ ...base, name: G }, { ...base, name: "a", memo: G }],
      history: [{ ...base, location: G, purchasedAt: NOW }],
    }[entity]
    const empty = { items: [], tags: [], lists: [], listItems: [], history: [] }
    const { data } = parseMergeData({ ...empty, [entity]: rows })
    expect(data[entity]).toEqual([])
  })
})
