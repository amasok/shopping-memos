import { describe, expect, it } from "vitest"
import { forceKind } from "@/test/forceKind"
import type { E2eeCell } from "../../encryptedColumns"
import { E2EE_COLUMNS } from "../../encryptedColumns"
import {
  decryptValue,
  deriveAuthKey,
  derivePasskeyKek,
  deriveRecoveryKek,
  deriveWrapKey,
  encryptValue,
  fromBase64Url,
  generateAccountKey,
  generateDataKey,
  generateDeviceCopyKey,
  generateRecoveryKey,
  hashAuthKey,
  importAesKey,
  openDeviceCopy,
  parseRecoveryKey,
  sealDeviceCopy,
  toBase64Url,
  unwrapKeyBytes,
  wrapKeyBytes,
  type AccountKeyBytes,
  type Bytes,
  type DataKeyBytes,
  type WrapContext,
} from ".."
import { hkdf } from "../keys"
import { encodeBase32, formatRecoveryKey } from "../recoveryKey"

const USER = "11111111-1111-4111-8111-111111111111"
const OTHER_USER = "33333333-3333-4333-8333-333333333333"
const ROW = "22222222-2222-4222-8222-222222222222"
const OTHER_ROW = "44444444-4444-4444-8444-444444444444"

const seq = (length: number, start: number): Bytes => Uint8Array.from({ length }, (_, i) => (i + start) & 255)
const hex = (value: string): Bytes => Uint8Array.from(value.match(/../g)!, (b) => parseInt(b, 16))
const AK = forceKind<AccountKeyBytes>(seq(32, 0))
const DK = forceKind<DataKeyBytes>(seq(32, 64))
const PRF = seq(32, 128)
const RECOVERY = seq(16, 200)
const RECOVERY_TEXT = "S34W-NJYC-SQ7C-ZM6H-TB9X-9NEP-TWTF-2"

const NAME: E2eeCell = { table: "items", column: "name", rowId: ROW }
const decryptFailure = { name: "E2eeCryptoError", reason: "decrypt" }

/** 同じ試験を jsdom と Node の両方で流す（crypto.jsdom.test.ts・crypto.node.test.ts） */
export function cryptoSuite(environment: string) {
  describe(`E2EE の暗号の部品（${environment}）`, () => {
    // 期待値は、この実装とは別に node:crypto（hkdfSync・createCipheriv）で作った
    describe("既知の値", () => {
      it("HKDF-SHA256 は RFC 5869 の試験 1 の値になる", async () => {
        const okm = await hkdf(hex("0b".repeat(22)), hex("000102030405060708090a0b0c"), hex("f0f1f2f3f4f5f6f7f8f9"))
        expect(okm).toEqual(hex("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf"))
      })

      it("AK から導く authKey とそのハッシュが決まった値になる", async () => {
        const authKey = await deriveAuthKey(AK, USER)
        expect(authKey).toBe("YUyU68x8OBNgM5UIvWorFWDnJbIbg9axpBm0-U1-ZJc")
        expect(await hashAuthKey(authKey)).toBe("kXRME6WD4HS5Xg1b-GOVhaE-VSQtLoxr_dzO4BuTWog")
      })

      it("決まった値の e1 を解ける（値の形・AAD が変わっていない）", async () => {
        const key = { version: 1, key: await importAesKey(DK) }
        expect(await decryptValue(key, NAME, "e1.p1.AQIDBAUGBwgJCgsMQaPO1JOXZDFwtWuSyVNqQThTV3rXFg")).toBe("牛乳")
      })

      it("決まった値の包みを解ける（鍵の導き方・AAD が変わっていない）", async () => {
        const account = { userId: USER, target: "account", version: 1 }
        expect(
          await unwrapKeyBytes(
            await deriveWrapKey(AK, USER),
            { userId: USER, kind: "account", ref: "account", target: "data", version: 1 },
            "w1.AgMEBQYHCAkKCwwNiBdFuH0l5Lw-uN5hOUGczjKoBw66B2X4xMfw8dwPk2nXo_PtzqoH9EsXuTiZM-ty"
          )
        ).toEqual(DK)
        expect(
          await unwrapKeyBytes(
            await deriveRecoveryKek(RECOVERY, USER),
            { ...account, kind: "recovery", ref: "recovery" },
            "w1.AwQFBgcICQoLDA0Ono-oWJywofq1JJ4EJkapZ5v12se7XSYj61Nfc4N11bsVrFG5WwiRsV4pr59Qi7_j"
          )
        ).toEqual(AK)
        expect(
          await unwrapKeyBytes(
            await derivePasskeyKek(PRF, USER),
            { ...account, kind: "passkey", ref: "cred-A_1" },
            "w1.BAUGBwgJCgsMDQ4P98xeVuo8p9rdXwo1xxF0CcgR_c_gV-WvAphZqANzrmfBq_Xje0XlM3fcf4Woibrl"
          )
        ).toEqual(AK)
      })

      it("復旧キーの base32 が決まった値になる", async () => {
        expect(encodeBase32(hex("ff"))).toBe("ZW")
        expect(await formatRecoveryKey(RECOVERY)).toBe(RECOVERY_TEXT)
        expect(await parseRecoveryKey(RECOVERY_TEXT)).toEqual(RECOVERY)
      })
    })

    describe("値の暗号化", () => {
      it.each(["牛乳", "", "\ufeff先頭の印", "改行\nとタブ\t", "👨‍👩‍👧", "あ".repeat(2000)])("暗号化した値を解くと元に戻る（%#）", async (plain) => {
        const key = { version: 3, key: await importAesKey(DK) }
        const value = await encryptValue(key, NAME, plain)
        expect(value).toMatch(/^e1\.p3\.[A-Za-z0-9_-]+$/)
        expect(await decryptValue(key, NAME, value)).toBe(plain)
      })

      it("同じ値を 2 回暗号化すると違う暗号文になる", async () => {
        const key = { version: 1, key: await importAesKey(DK) }
        const [a, b] = [await encryptValue(key, NAME, "牛乳"), await encryptValue(key, NAME, "牛乳")]
        expect(a).not.toBe(b)
        expect(await decryptValue(key, NAME, a)).toBe("牛乳")
        expect(await decryptValue(key, NAME, b)).toBe("牛乳")
      })

      it("別の行の暗号文に付け替えられた値は解けない", async () => {
        const key = { version: 1, key: await importAesKey(DK) }
        const value = await encryptValue(key, NAME, "牛乳")
        await expect(decryptValue(key, { ...NAME, rowId: OTHER_ROW }, value)).rejects.toMatchObject(decryptFailure)
      })

      it("どの列の暗号文も、ほかの列に付け替えると解けない", async () => {
        const key = { version: 1, key: await importAesKey(DK) }
        const cells = Object.entries(E2EE_COLUMNS).flatMap(([table, columns]) =>
          columns.map((column) => ({ table, column, rowId: ROW }) as E2eeCell)
        )
        expect(cells).toHaveLength(8)
        for (const from of cells) {
          const value = await encryptValue(key, from, "牛乳")
          for (const to of cells) {
            if (to === from) expect(await decryptValue(key, to, value)).toBe("牛乳")
            else await expect(decryptValue(key, to, value)).rejects.toMatchObject(decryptFailure)
          }
        }
      })

      it("違う鍵・違う版・書き換えた値は解けない", async () => {
        const key = { version: 1, key: await importAesKey(DK) }
        const value = await encryptValue(key, NAME, "牛乳")
        const other = { version: 1, key: await importAesKey(generateDataKey()) }
        await expect(decryptValue(other, NAME, value)).rejects.toMatchObject(decryptFailure)
        await expect(decryptValue({ ...key, version: 2 }, NAME, value)).rejects.toMatchObject({ reason: "version" })
        const body = fromBase64Url(value.slice("e1.p1.".length))
        body[body.length - 1] ^= 1
        await expect(decryptValue(key, NAME, `e1.p1.${toBase64Url(body)}`)).rejects.toMatchObject(decryptFailure)
      })

      it.each(["牛乳", "", "e1.p1.", "e1.p0.AQIDBAUGBwgJCgsMQaPO1JOXZDFwtWuSyVNqQThTV3rXFg", "s1.1.AAAA", "e1.p1.AAAA"])(
        "形の違う値は解かない（%s）",
        async (value) => {
          const key = { version: 1, key: await importAesKey(DK) }
          await expect(decryptValue(key, NAME, value)).rejects.toMatchObject({ reason: "format" })
        }
      )

      it("区切りの文字が入った行の ID は断る", async () => {
        const key = { version: 1, key: await importAesKey(DK) }
        await expect(encryptValue(key, { ...NAME, rowId: `${ROW}:x` }, "牛乳")).rejects.toMatchObject({ reason: "format" })
        await expect(encryptValue(key, { ...NAME, rowId: "" }, "牛乳")).rejects.toMatchObject({ reason: "format" })
      })
    })

    describe("鍵の包み", () => {
      const recovery: WrapContext = { userId: USER, kind: "recovery", ref: "recovery", target: "account", version: 1 }

      it("ほかの利用者の包みに差し替えると解けない", async () => {
        // 同じ復旧キーでも、利用者が違えば鍵も AAD も違う
        const wrapped = await wrapKeyBytes(await deriveRecoveryKek(RECOVERY, OTHER_USER), { ...recovery, userId: OTHER_USER }, AK)
        await expect(unwrapKeyBytes(await deriveRecoveryKek(RECOVERY, USER), recovery, wrapped)).rejects.toMatchObject(decryptFailure)
      })

      it("鍵が同じでも、持ち主・種類・参照・中身・版のどれかが違えば解けない", async () => {
        const kek = await deriveRecoveryKek(RECOVERY, USER)
        const wrapped = await wrapKeyBytes(kek, recovery, AK)
        expect(await unwrapKeyBytes(kek, recovery, wrapped)).toEqual(AK)
        for (const changed of [
          { userId: OTHER_USER },
          { kind: "passkey" },
          { ref: "cred" },
          { target: "data" },
          { version: 2 },
        ]) {
          await expect(unwrapKeyBytes(kek, { ...recovery, ...changed }, wrapped)).rejects.toMatchObject(decryptFailure)
        }
      })

      it("用途ごと・利用者ごとに違う鍵を導く", async () => {
        // 同じ 32 バイトを PRF と AK の両方に使っても、互いの包みは解けない
        const asPasskey = await derivePasskeyKek(forceKind(AK), USER)
        const wrapped = await wrapKeyBytes(asPasskey, recovery, forceKind(DK))
        await expect(unwrapKeyBytes(await deriveWrapKey(AK, USER), recovery, wrapped)).rejects.toMatchObject(decryptFailure)
        await expect(unwrapKeyBytes(await derivePasskeyKek(forceKind(AK), OTHER_USER), recovery, wrapped)).rejects.toMatchObject(decryptFailure)
        expect(await deriveAuthKey(AK, USER)).not.toBe(await deriveAuthKey(AK, OTHER_USER))
      })

      it("導いた鍵は取り出せない", async () => {
        for (const key of [await deriveWrapKey(AK, USER), await importAesKey(DK), await derivePasskeyKek(PRF, USER)]) {
          expect(key.extractable).toBe(false)
          await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow()
        }
      })

      it("32 バイトでない鍵・PRF の値と、形の違う包みは断る", async () => {
        const kek = await deriveWrapKey(AK, USER)
        await expect(derivePasskeyKek(seq(16, 0), USER)).rejects.toMatchObject({ reason: "format" })
        await expect(importAesKey(forceKind(seq(16, 0)))).rejects.toMatchObject({ reason: "format" })
        await expect(wrapKeyBytes(kek, recovery, forceKind(seq(31, 0)))).rejects.toMatchObject({ reason: "format" })
        await expect(wrapKeyBytes(kek, { ...recovery, version: 0 }, forceKind(AK))).rejects.toMatchObject({ reason: "format" })
        await expect(wrapKeyBytes(kek, { ...recovery, ref: "a:b" }, forceKind(AK))).rejects.toMatchObject({ reason: "format" })
        for (const wrapped of ["", "e1.AAAA", "w1.AAAA", "w1.A", "w1.あ"]) {
          await expect(unwrapKeyBytes(kek, recovery, wrapped)).rejects.toMatchObject({ reason: "format" })
        }
      })

      it("作る鍵は 32 バイトで、毎回違う", () => {
        expect(generateAccountKey()).toHaveLength(32)
        expect(toBase64Url(generateDataKey())).not.toBe(toBase64Url(generateDataKey()))
      })
    })

    describe("復旧キー", () => {
      it("作った復旧キーは読める", async () => {
        const { secret, text } = await generateRecoveryKey()
        expect(text).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]$/)
        expect(await parseRecoveryKey(text)).toEqual(secret)
      })

      it("復旧キーは打ち間違いを見つける", async () => {
        const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
        for (let i = 0; i < RECOVERY_TEXT.length; i++) {
          if (RECOVERY_TEXT[i] === "-") continue
          for (const char of alphabet) {
            if (char === RECOVERY_TEXT[i]) continue
            const typo = RECOVERY_TEXT.slice(0, i) + char + RECOVERY_TEXT.slice(i + 1)
            expect(await parseRecoveryKey(typo), typo).toBeNull()
          }
        }
      })

      it("小文字・全角・区切りの違いと、見まちがえやすい文字は直して読む", async () => {
        const secret = seq(16, 0)
        const text = await formatRecoveryKey(secret)
        expect(text).toMatch(/0/)
        expect(await parseRecoveryKey(text.toLowerCase().replaceAll("0", "o").replaceAll("-", " "))).toEqual(secret)
        const fullWidth = [...text].map((c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join("")
        expect(await parseRecoveryKey(fullWidth)).toEqual(secret)
      })

      it.each(["", "S34W", `${RECOVERY_TEXT}0`, RECOVERY_TEXT.replace("S", "U"), RECOVERY_TEXT.slice(0, -2)])(
        "長さか文字の違う入力は断る（%s）",
        async (input) => {
          expect(await parseRecoveryKey(input)).toBeNull()
        }
      )
    })

    it("作り直しの写しは、その端末の鍵と同じ利用者でだけ解け、鍵は取り出せない", async () => {
      const key = await generateDeviceCopyKey()
      const sealed = await sealDeviceCopy(key, USER, "{\"name\":\"牛乳\"}")
      expect(new TextDecoder().decode(sealed)).not.toContain("牛乳")
      expect(await openDeviceCopy(key, USER, sealed)).toBe("{\"name\":\"牛乳\"}")
      await expect(openDeviceCopy(key, OTHER_USER, sealed)).rejects.toMatchObject(decryptFailure)
      await expect(openDeviceCopy(await generateDeviceCopyKey(), USER, sealed)).rejects.toMatchObject(decryptFailure)
      const broken = sealed.slice()
      broken[broken.length - 1] ^= 1
      await expect(openDeviceCopy(key, USER, broken)).rejects.toMatchObject(decryptFailure)
      expect(key.extractable).toBe(false)
    })

    it("エラーに値や鍵が入らない", async () => {
      const key = { version: 1, key: await importAesKey(DK) }
      const error = await decryptValue(key, { ...NAME, rowId: OTHER_ROW }, await encryptValue(key, NAME, "牛乳")).catch((e) => e)
      expect(`${error.message}${JSON.stringify(error)}${String(error.cause)}`).not.toMatch(/e1\.p|牛乳/)
    })
  })
}
