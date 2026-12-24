// @vitest-environment node
import { describe, expect, it } from "vitest"
import { createKeySet, openWithRecoveryKey, type KeySetWraps } from "@/modules/e2ee/application/client/keyOperations"
import {
  decryptValue,
  deriveAuthKey,
  deriveMcpKek,
  deriveMcpProof,
  encryptValue,
  generateRecoveryKey,
  hashSecretValue,
  importAesKey,
  toBase64Url,
  unwrapKeyBytes,
} from "@/modules/e2ee/domain/crypto"
import { ACCOUNT_SLOT, RECOVERY_SLOT } from "@/modules/e2ee/domain/repositories/KeySetRepository"
import { issueMcpTokenInputSchema } from "@/shared/schemas/mcpTokens"
import { mcpWrapContext, parseMcpToken } from "../../../domain/token"
import { prepareMcpToken } from "../issueToken"

/** 端末でのトークンの発行の準備（#304） */
const USER = "11111111-1111-4111-8111-111111111111"
const CELL = { table: "items", column: "name", rowId: "22222222-2222-4222-8222-222222222222" } as const

async function openedKeys(generation = 1) {
  const { secret } = await generateRecoveryKey()
  const { input } = await createKeySet({ userId: USER, generation, recoverySecret: secret, passkeys: [] })
  const keySet: KeySetWraps = {
    generation,
    wraps: [
      { id: "r", ...RECOVERY_SLOT, targetVersion: generation, wrapped: input.recoveryWrap },
      { id: "a", ...ACCOUNT_SLOT, targetVersion: generation, wrapped: input.accountWrap },
    ],
  }
  return { keySet, opened: (await openWithRecoveryKey(USER, keySet, secret))! }
}

describe("端末でのトークンの準備", () => {
  it("トークンから、証しの値と、個人のデータの鍵を開ける（サーバーが要求の間にすること）", async () => {
    const { keySet, opened } = await openedKeys(3)
    const { token, input } = await prepareMcpToken(USER, keySet, opened.accountKey)
    const { id, secret } = parseMcpToken(token)!
    expect(input).toMatchObject({ id, generation: 3, authKey: await deriveAuthKey(opened.accountKey, USER) })
    expect(input.proofHash).toBe(await hashSecretValue(await deriveMcpProof(secret, id)))
    const raw = await unwrapKeyBytes(await deriveMcpKek(secret, id), mcpWrapContext(USER, id, 3), input.wrappedDataKey)
    const sealed = await encryptValue({ version: 3, key: opened.dataKey }, CELL, "卵")
    expect(await decryptValue({ version: 3, key: await importAesKey(raw) }, CELL, sealed)).toBe("卵")
  })

  it("サーバーに送る分には、トークンの秘密・証しの値・鍵が入らず、毎回別のトークンになる", async () => {
    const { keySet, opened } = await openedKeys()
    const first = await prepareMcpToken(USER, keySet, opened.accountKey)
    const { id, secret } = parseMcpToken(first.token)!
    const sent = JSON.stringify(first.input)
    for (const value of [toBase64Url(secret), await deriveMcpProof(secret, id), toBase64Url(opened.accountKey)]) {
      expect(sent).not.toContain(value)
    }
    expect(issueMcpTokenInputSchema.safeParse({ ...first.input, name: "Muse", scopes: ["read"] }).success).toBe(true)
    const second = await prepareMcpToken(USER, keySet, opened.accountKey)
    expect(second.token).not.toBe(first.token)
    expect(second.input.id).not.toBe(first.input.id)
  })

  it("鍵が合わなければ作らず、エラーに鍵の値を入れない", async () => {
    const [{ keySet }, { opened }] = [await openedKeys(), await openedKeys()]
    const error = await prepareMcpToken(USER, keySet, opened.accountKey).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ name: "E2eeCryptoError", reason: "decrypt" })
    expect(String(error)).not.toContain(toBase64Url(opened.accountKey))
    await expect(prepareMcpToken(USER, { ...keySet, generation: 2 }, opened.accountKey)).rejects.toMatchObject({
      reason: "version",
    })
  })
})
