import { beforeAll, describe, expect, it, vi } from "vitest"
import { forceKind } from "@/test/forceKind"
import type { E2eeCell } from "../../encryptedColumns"
import {
  confirmationNumber,
  connectsToHeldKey,
  decryptValue,
  deriveGroupAccessValue,
  deriveQrLookupValue,
  encryptValue,
  formatQrInvite,
  fromBase64Url,
  generateGroupKey,
  generateIdentityKey,
  generateQrSecret,
  hashSecretValue,
  importAesKey,
  importGroupValueKey,
  importPublicKey,
  memberProof,
  openIdentityKey,
  openPreviousKey,
  openQrWrap,
  openSealedGroupKey,
  openSelfWrap,
  parseQrInvite,
  sealGroupKey,
  toBase64Url,
  verifyMemberProof,
  wrapForQr,
  wrapForSelf,
  wrapPreviousKey,
  type Bytes,
  type DataKey,
  type DataKeyBytes,
  type GroupDataKey,
  type GroupKey,
  type IdentityKey,
} from ".."

const GROUP = "55555555-5555-4555-8555-555555555555"
const OTHER_GROUP = "66666666-6666-4666-8666-666666666666"
const USER = "11111111-1111-4111-8111-111111111111"
const OTHER_USER = "33333333-3333-4333-8333-333333333333"
const NAME: E2eeCell = { table: "items", column: "name", rowId: "22222222-2222-4222-8222-222222222222" }

const seq = (length: number, start: number): Bytes => Uint8Array.from({ length }, (_, i) => (i + start) & 255)
const DK = forceKind<DataKeyBytes>(seq(32, 64))
const SECRET = seq(32, 150)
const V1: GroupKey = { groupId: GROUP, keyId: "AAAAAAAAAAAAAAA1", version: 1, raw: forceKind(seq(32, 10)) }
const V2: GroupKey = { groupId: GROUP, keyId: "AAAAAAAAAAAAAAA2", version: 2, raw: forceKind(seq(32, 90)) }

// 秘密鍵が 01 02 … 20 の公開鍵の組。期待値はどれも、この実装とは別に node:crypto で作った
const PUBLIC_KEY = "BFFcPW6545a5BNP-yn9U_c0MwemXvzddylFa0KbDtANfRTa-OlDzGPv5pUdZAqIhUCvvDVfgjFOyzApW8X2fk1Q"
const WRAPPED_PRIVATE_KEY =
  "w1.BgcICQoLDA0ODxAR7f1Lamh1WSeLSYRmyEwajI4_OtMqWg-8dVC8AxkmcTc5xugeHYXuqV8J5wqVIO0fLEV7mgmnYC4uyvOt8N8ugoHUqh2WSo9LE83XosJ7oFh7RG-NCZj0mpsCPAy-UXSaq-b506D4sJuHoMb6aP_DENejzhQAp0XSF2Z7yT52YwDWlXVlZfX2vAvvzNOIk2OFqNkCze9ymp_P6Q"

const decryptFailure = { name: "E2eeCryptoError", reason: "decrypt" }
const formatFailure = { name: "E2eeCryptoError", reason: "format" }
const versionFailure = { name: "E2eeCryptoError", reason: "version" }

/** 最後のバイトを書き換えた値 */
function tamper(value: string): string {
  const at = value.lastIndexOf(".") + 1
  const body = fromBase64Url(value.slice(at))
  body[body.length - 1] ^= 1
  return value.slice(0, at) + toBase64Url(body)
}

/** 同じ試験を jsdom と Node の両方で流す */
export function groupCryptoSuite(environment: string) {
  describe(`グループの E2EE の暗号の部品（#300。${environment}）`, () => {
    let dataKey: DataKey
    let otherDataKey: DataKey
    let me: IdentityKey & { wrappedPrivateKey: string }
    let other: IdentityKey & { wrappedPrivateKey: string }

    beforeAll(async () => {
      dataKey = await importAesKey(DK)
      otherDataKey = await importAesKey(forceKind(seq(32, 65)))
      me = await generateIdentityKey(dataKey, USER, 1)
      other = await generateIdentityKey(otherDataKey, OTHER_USER, 1)
    })

    describe("既知の値（形・鍵の導き方・AAD が変わっていない）", () => {
      it("グループの値を解ける", async () => {
        const value = "e1.gAAAAAAAAAAAAAAA1.AQIDBAUGBwgJCgsMpBDByTMnicwy4LGm-O5_INtKSA"
        expect(await decryptValue(await importGroupValueKey(V1), NAME, value)).toBe("卵")
      })

      it("通行の値・QR の照合の値と、そのハッシュ", async () => {
        const access = await deriveGroupAccessValue(V1)
        expect(access).toBe("PBoE_UdjlxGbPBaDJsmmFU4JzYlBNUi2btCCEPwc72k")
        expect(await hashSecretValue(access)).toBe("5gLV0JK6BW4z0FiiCHNWUm6IgMJXbv115xokLf76fLA")
        expect(await deriveQrLookupValue(SECRET)).toBe("PgGR5yDJ7owaS1-tcryJLJaXnL851zD21kY3pxmIeqg")
      })

      it("self・前の鍵・QR の包み", async () => {
        const self = "w1.AgMEBQYHCAkKCwwNYkrbJmcdaUPWeMaLTm1k48meZ7_zKA19w0cWuGyV5nXrflZ3L-ONm21GAN9JPbhD"
        const previous = "w1.AwQFBgcICQoLDA0OS8cR1_nLmSCZpeJKXYpzUUfpRKW_LevsnlebDoxwFwsvV3zWcE0tbWMe_7FOt-Eo"
        const qr = "w1.BQYHCAkKCwwNDg8Q3SQ7_lb6VcOXTy1LEKsB0a_C8fsy3OiUDNTScPdlIUMVhJXKIePW0EmEwfll6XtC"
        expect(await openSelfWrap(dataKey, USER, V1, self)).toEqual(V1)
        expect(await openPreviousKey(V2, { keyId: V1.keyId, wrapped: previous })).toEqual(V1)
        expect(await openQrWrap(SECRET, V1, qr)).toEqual(V1)
      })

      it("公開鍵の組を開き、sealed を開ける", async () => {
        const identity = await openIdentityKey(dataKey, USER, 1, {
          publicKey: PUBLIC_KEY,
          wrappedPrivateKey: WRAPPED_PRIVATE_KEY,
        })
        expect(identity.proof).toBe("HCgUsdsY_NM7eXycjo82pZk0K_vBnkfbkOk9kWGWaV0")
        const sealed =
          "g1.BB8UAUa_sbJR-E9N2-DUzc_Xev2YSpUg41eUAh-DErue7JlaCLH6dwTfPcwLUKlmUmP7dxH5X5-KRJxQluR8iSsEBQYHCAkKCwwNDg_58qwAqHxjM-JchPoz7nDfIai2WDHLLBcI7pU69LhsTSdyj9Yq016MluNkYdDXVSk"
        expect(await openSealedGroupKey(identity, USER, V1, sealed)).toEqual(V1)
      })

      it("公開鍵の証しと確認番号", async () => {
        expect(await memberProof(V1, USER, PUBLIC_KEY)).toBe("BBOR54oejt-9OsnGNb21V72WWB9ZVBcglQMLVfrQWYY")
        expect(await confirmationNumber(USER, PUBLIC_KEY)).toBe("2810 1125 6274 4518 1769")
      })
    })

    describe("グループの値", () => {
      it("e1.g の形になり、解くと元に戻る", async () => {
        const key = await importGroupValueKey(V1)
        const value = await encryptValue(key, NAME, "卵")
        expect(value).toMatch(/^e1\.gAAAAAAAAAAAAAAA1\.[A-Za-z0-9_-]+$/)
        expect(await decryptValue(key, NAME, value)).toBe("卵")
        expect(key.key.extractable).toBe(false)
      })

      it("ほかの版・ほかのグループ・個人の鍵では解けず、行を付け替えても解けない", async () => {
        const key = await importGroupValueKey(V1)
        const value = await encryptValue(key, NAME, "卵")
        await expect(decryptValue(await importGroupValueKey(V2), NAME, value)).rejects.toMatchObject(versionFailure)
        // 鍵の ID が同じでも、グループが違えば導く鍵が違う
        const otherGroup = await importGroupValueKey({ ...V1, groupId: OTHER_GROUP })
        await expect(decryptValue(otherGroup, NAME, value)).rejects.toMatchObject(decryptFailure)
        await expect(decryptValue({ version: 1, key: forceKind<DataKey>(key.key) }, NAME, value)).rejects.toMatchObject(versionFailure)
        await expect(decryptValue(key, { ...NAME, rowId: "x" }, value)).rejects.toMatchObject(decryptFailure)
        const personal = await encryptValue({ version: 1, key: forceKind<DataKey>(key.key) }, NAME, "薬")
        await expect(decryptValue(key, NAME, personal)).rejects.toMatchObject(versionFailure)
      })

      it("形の違う鍵の ID では暗号化しない", async () => {
        const { key } = await importGroupValueKey(V1)
        await expect(encryptValue({ keyId: "short", key }, NAME, "卵")).rejects.toMatchObject(formatFailure)
      })
    })

    it("新しいグループの鍵は、毎回違う 32 バイトと 16 文字の ID になる", () => {
      const [a, b] = [generateGroupKey(GROUP, 1), generateGroupKey(GROUP, 1)]
      expect(a).toMatchObject({ groupId: GROUP, version: 1 })
      expect(a.raw).toHaveLength(32)
      expect(a.keyId).toMatch(/^[A-Za-z0-9_-]{16}$/)
      expect(a.keyId).not.toBe(b.keyId)
      expect(a.raw).not.toEqual(b.raw)
    })

    describe("公開鍵の組", () => {
      it("開き直すと、同じ本人の値になり、秘密鍵は取り出せない", async () => {
        const opened = await openIdentityKey(dataKey, USER, 1, me)
        expect(opened).toMatchObject({ publicKey: me.publicKey, proof: me.proof })
        expect(opened.privateKey.extractable).toBe(false)
        expect(me.privateKey.extractable).toBe(false)
        expect(me.proof).not.toBe(other.proof)
      })

      it("公開鍵・利用者・世代・DK のどれかが違えば開けない", async () => {
        const swapped = { ...me, publicKey: other.publicKey }
        await expect(openIdentityKey(dataKey, USER, 1, swapped)).rejects.toMatchObject(decryptFailure)
        await expect(openIdentityKey(dataKey, OTHER_USER, 1, me)).rejects.toMatchObject(decryptFailure)
        await expect(openIdentityKey(dataKey, USER, 2, me)).rejects.toMatchObject(decryptFailure)
        await expect(openIdentityKey(otherDataKey, USER, 1, me)).rejects.toMatchObject(decryptFailure)
      })

      it("P-256 の点でない公開鍵は断る", async () => {
        const raw = fromBase64Url(PUBLIC_KEY)
        const offCurve = raw.slice()
        offCurve[64] ^= 1
        const compressed = raw.slice(0, 33)
        compressed[0] = 2
        for (const bad of [offCurve, compressed, raw.slice(0, 64), new Uint8Array(65), new Uint8Array(0)]) {
          await expect(importPublicKey(toBase64Url(bad))).rejects.toMatchObject(formatFailure)
          await expect(sealGroupKey(V1, { userId: USER, publicKey: toBase64Url(bad) })).rejects.toMatchObject(formatFailure)
          await expect(confirmationNumber(USER, toBase64Url(bad))).rejects.toMatchObject(formatFailure)
        }
      })
    })

    describe("sealed", () => {
      it("相手だけが開ける。毎回違う値になる", async () => {
        const sealed = await sealGroupKey(V1, { userId: USER, publicKey: me.publicKey })
        expect(sealed).toMatch(/^g1\.[A-Za-z0-9_-]+$/)
        expect(await openSealedGroupKey(me, USER, V1, sealed)).toEqual(V1)
        expect(await sealGroupKey(V1, { userId: USER, publicKey: me.publicKey })).not.toBe(sealed)
        await expect(openSealedGroupKey(other, USER, V1, sealed)).rejects.toMatchObject(decryptFailure)
      })

      it("グループ・鍵の ID・版・相手のどれかを付け替えるか、書き換えると開けない", async () => {
        const sealed = await sealGroupKey(V1, { userId: USER, publicKey: me.publicKey })
        for (const changed of [{ groupId: OTHER_GROUP }, { keyId: V2.keyId }, { version: 2 }]) {
          await expect(openSealedGroupKey(me, USER, { ...V1, ...changed }, sealed)).rejects.toMatchObject(decryptFailure)
        }
        await expect(openSealedGroupKey(me, OTHER_USER, V1, sealed)).rejects.toMatchObject(decryptFailure)
        await expect(openSealedGroupKey(me, USER, V1, tamper(sealed))).rejects.toMatchObject(decryptFailure)
        // 一時の公開鍵を、ほかの点に替える
        const body = fromBase64Url(sealed.slice(3))
        body.set(fromBase64Url(other.publicKey))
        await expect(openSealedGroupKey(me, USER, V1, `g1.${toBase64Url(body)}`)).rejects.toMatchObject(decryptFailure)
      })

      it.each(["", "g1.", "g1.AAAA", "w1.AAAA", "g1.あ"])("形の違う値は断る（%s）", async (sealed) => {
        await expect(openSealedGroupKey(me, USER, V1, sealed)).rejects.toMatchObject(formatFailure)
      })
    })

    it("self は、鍵・利用者・グループ・鍵の ID・版のどれかが違えば開けない", async () => {
      const wrapped = await wrapForSelf(dataKey, USER, V1)
      expect(await openSelfWrap(dataKey, USER, V1, wrapped)).toEqual(V1)
      await expect(openSelfWrap(otherDataKey, USER, V1, wrapped)).rejects.toMatchObject(decryptFailure)
      await expect(openSelfWrap(dataKey, OTHER_USER, V1, wrapped)).rejects.toMatchObject(decryptFailure)
      for (const changed of [{ groupId: OTHER_GROUP }, { keyId: V2.keyId }, { version: 2 }]) {
        await expect(openSelfWrap(dataKey, USER, { ...V1, ...changed }, wrapped)).rejects.toMatchObject(decryptFailure)
      }
    })

    describe("鎖と偽の鍵", () => {
      const V3: GroupKey = { groupId: GROUP, keyId: "AAAAAAAAAAAAAAA3", version: 3, raw: forceKind(seq(32, 170)) }
      const link = async (current: GroupKey, previous: GroupKey) => ({
        keyId: previous.keyId,
        wrapped: await wrapPreviousKey(current, previous),
      })

      it("今の鍵から、前の版をすべて開ける。前の鍵からは新しい鍵を開けない", async () => {
        const second = await openPreviousKey(V3, await link(V3, V2))
        expect(second).toEqual(V2)
        expect(await openPreviousKey(second, await link(V2, V1))).toEqual(V1)
        const forward = { keyId: V2.keyId, wrapped: (await link(V3, V2)).wrapped }
        await expect(openPreviousKey(V2, forward)).rejects.toMatchObject(decryptFailure)
        await expect(openPreviousKey(V1, forward)).rejects.toMatchObject(versionFailure)
      })

      it("版が続いていない鍵・ほかのグループの鍵は、鎖に入れない", async () => {
        await expect(wrapPreviousKey(V3, V1)).rejects.toMatchObject(versionFailure)
        await expect(wrapPreviousKey(V1, V2)).rejects.toMatchObject(versionFailure)
        await expect(wrapPreviousKey(V2, { ...V1, groupId: OTHER_GROUP })).rejects.toMatchObject(versionFailure)
      })

      it("鎖が、持っている鍵に行き着けば受け取る", async () => {
        const links = [await link(V3, V2), await link(V2, V1)]
        expect(await connectsToHeldKey(V3, links, V1)).toBe(true)
        expect(await connectsToHeldKey(V3, links, V2)).toBe(true)
        expect(await connectsToHeldKey(V1, [], V1)).toBe(true)
      })

      it("鎖の途中で開いた鍵は 0 で埋め、渡した鍵は変えない", async () => {
        const links = [await link(V3, V2), await link(V2, V1)]
        const decrypt = vi.spyOn(crypto.subtle, "decrypt")
        try {
          expect(await connectsToHeldKey(V3, links, V1)).toBe(true)
          const opened = await Promise.all(decrypt.mock.results.map((result) => result.value as Promise<ArrayBuffer>))
          expect(opened).toHaveLength(2)
          for (const buffer of opened) expect(new Uint8Array(buffer)).toEqual(new Uint8Array(32))
        } finally {
          decrypt.mockRestore()
        }
        expect(V3.raw).toEqual(seq(32, 170))
        expect(V1.raw).toEqual(seq(32, 10))
      })

      it("サーバーが作った偽の鍵は、どの鎖を付けても受け取らない", async () => {
        const fake: GroupKey = { ...generateGroupKey(GROUP, 2) }
        const fakeOld: GroupKey = { ...V1, raw: forceKind(seq(32, 200)) }
        // 本物の鎖・偽の前の鍵を包んだ鎖・鎖なし・形の違う鎖
        expect(await connectsToHeldKey(fake, [await link(V2, V1)], V1)).toBe(false)
        expect(await connectsToHeldKey(fake, [await link(fake, fakeOld)], V1)).toBe(false)
        expect(await connectsToHeldKey(fake, [], V1)).toBe(false)
        expect(await connectsToHeldKey(fake, [{ keyId: V1.keyId, wrapped: "x" }], V1)).toBe(false)
        // 同じ版の、中身の違う鍵
        expect(await connectsToHeldKey(fakeOld, [], V1)).toBe(false)
      })

      it("持っている鍵より古い版・ほかのグループ・途中の切れた鎖は受け取らない", async () => {
        expect(await connectsToHeldKey(V1, [], V2)).toBe(false)
        expect(await connectsToHeldKey({ ...V2, groupId: OTHER_GROUP }, [await link(V2, V1)], V1)).toBe(false)
        expect(await connectsToHeldKey(V3, [await link(V3, V2)], V1)).toBe(false)
        expect(await connectsToHeldKey(V3, [await link(V2, V1), await link(V3, V2)], V1)).toBe(false)
      })
    })

    describe("公開鍵の証し", () => {
      it("すり替えられた公開鍵・ほかの利用者・ほかの版の鍵の証しは合わない", async () => {
        const proof = await memberProof(V1, USER, me.publicKey)
        expect(await verifyMemberProof(V1, USER, me.publicKey, proof)).toBe(true)
        expect(await verifyMemberProof(V1, USER, other.publicKey, proof)).toBe(false)
        expect(await verifyMemberProof(V1, OTHER_USER, me.publicKey, proof)).toBe(false)
        expect(await verifyMemberProof(V2, USER, me.publicKey, proof)).toBe(false)
        expect(await verifyMemberProof({ ...V1, groupId: OTHER_GROUP }, USER, me.publicKey, proof)).toBe(false)
      })

      it.each(["", "AAAA", "あ", "A"])("形の違う証しは合わない（%s）", async (proof) => {
        expect(await verifyMemberProof(V1, USER, me.publicKey, proof)).toBe(false)
      })
    })

    describe("QR コード", () => {
      it("文字列から秘密を読み、鍵を開ける", async () => {
        const secret = generateQrSecret()
        const text = formatQrInvite(secret)
        expect(text).toMatch(/^shopping-memos-join:1:[A-Za-z0-9_-]{43}$/)
        expect(parseQrInvite(text)).toEqual(secret)
        expect(await openQrWrap(secret, V1, await wrapForQr(secret, V1))).toEqual(V1)
      })

      it("違う秘密・付け替えた鍵の ID では開けず、照合の値から包む鍵は作れない", async () => {
        const wrapped = await wrapForQr(SECRET, V1)
        await expect(openQrWrap(generateQrSecret(), V1, wrapped)).rejects.toMatchObject(decryptFailure)
        await expect(openQrWrap(SECRET, { ...V1, keyId: V2.keyId }, wrapped)).rejects.toMatchObject(decryptFailure)
        const lookup = fromBase64Url(await deriveQrLookupValue(SECRET))
        await expect(openQrWrap(lookup, V1, wrapped)).rejects.toMatchObject(decryptFailure)
      })

      it.each([
        "",
        "https://example.com/",
        "shopping-memos-join:1:",
        `shopping-memos-join:2:${toBase64Url(SECRET)}`,
        `shopping-memos-join:1:${toBase64Url(SECRET)}=`,
        `shopping-memos-join:1:${toBase64Url(SECRET.slice(1))}`,
        ` shopping-memos-join:1:${toBase64Url(SECRET)}`,
      ])("このアプリの招待でない文字列は読まない（%#）", (text) => {
        expect(parseQrInvite(text)).toBeNull()
      })
    })

    it("確認番号は 4 桁ずつの 20 桁で、公開鍵か利用者が違えば変わる", async () => {
      const number = await confirmationNumber(USER, me.publicKey)
      expect(number).toMatch(/^\d{4}( \d{4}){4}$/)
      expect(await confirmationNumber(USER, me.publicKey)).toBe(number)
      expect(await confirmationNumber(USER, other.publicKey)).not.toBe(number)
      expect(await confirmationNumber(OTHER_USER, me.publicKey)).not.toBe(number)
    })

    it("用途ごとに違う値を導く", async () => {
      const access = await deriveGroupAccessValue(V1)
      expect(await deriveGroupAccessValue(V2)).not.toBe(access)
      expect(await deriveGroupAccessValue({ ...V1, groupId: OTHER_GROUP })).not.toBe(access)
      // 通行の値（サーバーに送る）を鍵にしても、グループの値は解けない
      const value = await encryptValue(await importGroupValueKey(V1), NAME, "卵")
      const accessKey = await importAesKey(forceKind(fromBase64Url(access)))
      const fromAccess = { keyId: V1.keyId, key: forceKind<GroupDataKey>(accessKey) }
      await expect(decryptValue(fromAccess, NAME, value)).rejects.toMatchObject(decryptFailure)
    })
  })
}
