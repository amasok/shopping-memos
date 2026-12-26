import { describe, expect, it } from "vitest"
import {
  deriveMcpKek,
  deriveMcpProof,
  deriveMcpRequestKey,
  hashSecretValue,
  unwrapKeyBytes,
  wrapKeyBytes,
  type Bytes,
  type DataKeyBytes,
} from "@/modules/e2ee/domain/crypto"
import { forceKind } from "@/test/forceKind"
import { createNameMatcher } from "../itemSearch"
import { createRequestIds } from "../requestIds"
import { formatMcpToken, mcpTokenEnvironment, mcpTokenExpiresAt, mcpWrapContext, parseMcpToken } from "../token"

const USER = "11111111-1111-4111-8111-111111111111"
const OTHER_USER = "33333333-3333-4333-8333-333333333333"
const ID = "55555555-5555-4555-8555-555555555555"
const OTHER_ID = "66666666-6666-4666-8666-666666666666"
const seq = (length: number, start: number): Bytes => Uint8Array.from({ length }, (_, i) => (i + start) & 255)
const SECRET = seq(32, 10)
const DK = forceKind<DataKeyBytes>(seq(32, 64))
const TOKEN = `smm1.${ID}.CgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCk`
const decryptFailure = { name: "E2eeCryptoError", reason: "decrypt" }

/** 端末が包み、サーバーが開くので、同じ試験を jsdom と Node の両方で流す */
export function tokenSuite(environment: string) {
  describe(`外部のエージェントのトークン（#304。${environment}）`, () => {
    // 期待値は、この実装とは別に node:crypto（hkdfSync・createCipheriv）で作った
    it("証しの値・包む鍵・AAD が決まった値になる", async () => {
      const proof = await deriveMcpProof(SECRET, ID)
      expect(proof).toBe("IEhxNaeJ4jxmcQq54hEDp6GPYR-6eLAXUKx4MxkhOjs")
      expect(await hashSecretValue(proof)).toBe("9Vxb7FKVry1EodH5JEwwgQwiSdnXzP3TDa5gzpVb63g")
      const wrapped = "w1.AQIDBAUGBwgJCgsMWtSE1i2fWfz0vSzsX8Rar5tIi-uAsMXH4-4WV08Rwb-Mc1nC8u0PztjSDxS0l3Jz"
      expect(await unwrapKeyBytes(await deriveMcpKek(SECRET, ID), mcpWrapContext(USER, ID, 1), wrapped)).toEqual(DK)
    })

    it("別の人・別のトークン・別の世代の包みに差し替えても開かない", async () => {
      const kek = await deriveMcpKek(SECRET, ID)
      const wrapped = await wrapKeyBytes(kek, mcpWrapContext(USER, ID, 1), DK)
      for (const context of [
        mcpWrapContext(OTHER_USER, ID, 1),
        mcpWrapContext(USER, OTHER_ID, 1),
        mcpWrapContext(USER, ID, 2),
        { ...mcpWrapContext(USER, ID, 1), kind: "account" },
      ]) {
        await expect(unwrapKeyBytes(kek, context, wrapped)).rejects.toMatchObject(decryptFailure)
      }
      for (const other of [await deriveMcpKek(seq(32, 11), ID), await deriveMcpKek(SECRET, OTHER_ID)]) {
        await expect(unwrapKeyBytes(other, mcpWrapContext(USER, ID, 1), wrapped)).rejects.toMatchObject(decryptFailure)
      }
    })

    it("包む鍵は取り出せず、証しの値は包む鍵やトークンの秘密と違う", async () => {
      expect((await deriveMcpKek(SECRET, ID)).extractable).toBe(false)
      expect(TOKEN).not.toContain(await deriveMcpProof(SECRET, ID))
      expect(await deriveMcpProof(SECRET, OTHER_ID)).not.toBe(await deriveMcpProof(SECRET, ID))
    })

    it("秘密の長さが 32 バイトでなければ、鍵も証しも作らない", async () => {
      await expect(deriveMcpKek(seq(31, 0), ID)).rejects.toMatchObject({ reason: "format" })
      await expect(deriveMcpProof(seq(33, 0), ID)).rejects.toMatchObject({ reason: "format" })
    })

    it("トークンの文字列を作り、読み戻せる", () => {
      expect(formatMcpToken({ id: ID, secret: SECRET })).toBe(TOKEN)
      expect(parseMcpToken(TOKEN)).toEqual({ id: ID, secret: SECRET })
    })

    it.each([
      ["空", ""],
      ["前置きが違う", TOKEN.replace("smm1", "smm2")],
      ["ID が大文字", TOKEN.replace(ID, "AAAAAAAA-5555-4555-8555-555555555555")],
      ["秘密が短い", TOKEN.slice(0, -1)],
      ["秘密が長い", `${TOKEN}A`],
      ["秘密の余りのビットが 0 でない", `${TOKEN.slice(0, -1)}l`],
      ["後ろに空白", `${TOKEN} `],
      ["後ろに改行", `${TOKEN}\n`],
      ["部品が多い", `${TOKEN}.x`],
    ])("形の違うトークンは読まない（%s）", (_, value) => {
      expect(parseMcpToken(value)).toBeNull()
    })

    // 期待値は、この実装とは別に node:crypto（hkdfSync・createHmac）で作った
    it("要求の ID は、決まった値の UUID の版 8 になる。入力のキーの順は問わない", async () => {
      const key = await deriveMcpRequestKey(DK, ID)
      const idFor = (item: Record<string, unknown>) =>
        createRequestIds(key, { tool: "add_items", requestId: "request-1", input: { items: [item] } })("item", 2)
      expect(await idFor({ name: "牛乳", quantity: 1 })).toBe("c076f845-68b3-8b8b-bacd-e0965e02bcfe")
      expect(await idFor({ quantity: 1, name: "牛乳" })).toBe("c076f845-68b3-8b8b-bacd-e0965e02bcfe")
    })

    it("要求の ID は、鍵・トークン・道具・request_id・入力・番号・用途のどれが違っても別になる", async () => {
      const base = { tool: "add_items", requestId: "request-1", input: { a: ["b"] } as unknown }
      const key = await deriveMcpRequestKey(DK, ID)
      const ids = await Promise.all([
        createRequestIds(key, base)("item", 1),
        createRequestIds(await deriveMcpRequestKey(forceKind(SECRET), ID), base)("item", 1),
        createRequestIds(await deriveMcpRequestKey(DK, OTHER_ID), base)("item", 1),
        createRequestIds(key, { ...base, tool: "update_item" })("item", 1),
        createRequestIds(key, { ...base, requestId: "request-2" })("item", 1),
        createRequestIds(key, { ...base, input: { a: "b" } })("item", 1),
        createRequestIds(key, { ...base, input: { a: null } })("item", 1),
        createRequestIds(key, base)("item", 2),
        createRequestIds(key, base)("operation", 1),
      ])
      expect(new Set(ids).size).toBe(ids.length)
      for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    })

    it("要求の ID を作る鍵は取り出せない", async () => {
      expect((await deriveMcpRequestKey(DK, ID)).extractable).toBe(false)
    })

    it("読み戻せない部品からは作らず、エラーに値を入れない", () => {
      expect(() => formatMcpToken({ id: ID.replaceAll("5", "A"), secret: SECRET })).toThrow(/^トークンの部品の形が違います$/)
      expect(() => formatMcpToken({ id: ID, secret: seq(16, 0) })).toThrow(/^トークンの部品の形が違います$/)
    })

    it("期限は発行からの日数で決まり、環境は VERCEL_ENV か local になる", () => {
      expect(mcpTokenExpiresAt(new Date("2026-12-25T00:00:00Z"), 90)).toEqual(new Date("2027-03-25T00:00:00Z"))
      expect(["production", "preview", undefined, ""].map(mcpTokenEnvironment)).toEqual([
        "production",
        "preview",
        "local",
        "local",
      ])
    })

    it.each([
      ["乳", "豆乳", true],
      ["乳", "卵", false],
      ["ＭＩＬＫ", "low-fat milk", true],
      ["ﾊﾞﾀｰ", "無塩バター", true],
      ["ぎゅうにゅう", "ギュウニュウ", false],
      [".*", "牛乳", false],
    ])("名前の検索: %s は %s に%s", (query, name, expected) => {
      expect(createNameMatcher(query)(name)).toBe(expected)
    })
  })
}
