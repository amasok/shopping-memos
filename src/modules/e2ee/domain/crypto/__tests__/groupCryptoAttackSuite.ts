import { beforeAll, describe, expect, it } from "vitest"
import { forceKind } from "@/test/forceKind"
import type { E2eeCell } from "../../encryptedColumns"
import {
  confirmationNumber,
  connectsToHeldKey,
  decryptValue,
  deriveGroupAccessValue,
  deriveQrLookupValue,
  E2eeCryptoError,
  encryptValue,
  formatQrInvite,
  fromBase64Url,
  generateGroupKey,
  generateIdentityKey,
  generateQrSecret,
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
  unwrapKeyBytes,
  verifyMemberProof,
  wrapForQr,
  wrapForSelf,
  wrapPreviousKey,
  type Bytes,
  type DataKey,
  type GroupKey,
  type IdentityKey,
  type PreviousKeyLink,
  type WrappingKey,
} from ".."

/** グループの暗号の部品（#300 の 1.2）を、偽の鍵・壊れた値・用途の取り違えで壊しにいく */

const GROUP = "55555555-5555-4555-8555-555555555555"
const OTHER_GROUP = "66666666-6666-4666-8666-666666666666"
const USER = "11111111-1111-4111-8111-111111111111"
const NAME: E2eeCell = { table: "items", column: "name", rowId: "22222222-2222-4222-8222-222222222222" }

const seq = (length: number, start: number): Bytes => Uint8Array.from({ length }, (_, i) => (i + start) & 255)
const key = (version: number, groupId = GROUP): GroupKey => ({
  groupId,
  keyId: `KEYKEYKEYKEY${String(version).padStart(4, "0")}`,
  version,
  raw: forceKind(seq(32, version * 37 + (groupId === GROUP ? 0 : 101))),
})
const link = async (current: GroupKey, previous: GroupKey): Promise<PreviousKeyLink> => ({
  keyId: previous.keyId,
  wrapped: await wrapPreviousKey(current, previous),
})
/** 版 top から版 1 までの本物の鎖（版の大きい順） */
async function chain(top: number, groupId = GROUP): Promise<PreviousKeyLink[]> {
  const links: PreviousKeyLink[] = []
  for (let v = top; v > 1; v--) links.push(await link(key(v, groupId), key(v - 1, groupId)))
  return links
}

/** 最後の文字を、解いたバイト列が同じになりうる別の文字に替える（余りのビットだけを立てる） */
function nonCanonical(value: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
  return value.slice(0, -1) + alphabet[alphabet.indexOf(value.slice(-1)) + 1]
}

async function captured(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("失敗するはずの処理が成功した")
    },
    (error: unknown) => error
  )
}

export function groupCryptoAttackSuite(environment: string) {
  describe(`グループの暗号の部品への攻撃（#300。${environment}）`, () => {
    let dataKey: DataKey
    let me: IdentityKey & { wrappedPrivateKey: string }

    beforeAll(async () => {
      dataKey = await importAesKey(forceKind(seq(32, 64)))
      me = await generateIdentityKey(dataKey, USER, 1)
    })

    describe("偽の鍵（鎖の細工）", () => {
      it("順を入れ替えた鎖・リンクを 1 つ抜いた鎖・重ねた鎖は受け取らない", async () => {
        const links = await chain(5)
        expect(await connectsToHeldKey(key(5), links, key(1))).toBe(true)
        const [a, b, c, d] = links
        for (const broken of [[b, a, c, d], [a, b, d, c], [a, c, d], [a, a, b, c, d], [d, c, b, a], [b, c, d]]) {
          expect(await connectsToHeldKey(key(5), broken, key(1))).toBe(false)
        }
      })

      it("持っている版より先の余分なリンクは使わない（壊れていても結果は変わらない）", async () => {
        const garbage = { keyId: "x", wrapped: "garbage" }
        const links = [await link(key(3), key(2)), garbage, garbage]
        expect(await connectsToHeldKey(key(3), links, key(2))).toBe(true)
        expect(await connectsToHeldKey(key(3), links, key(1))).toBe(false)
        expect(await connectsToHeldKey(key(2), [garbage], key(2))).toBe(true)
      })

      it("長い鎖でも、本物は受け取り、途中の 1 つが壊れていれば受け取らない", async () => {
        const links = await chain(60)
        expect(await connectsToHeldKey(key(60), links, key(1))).toBe(true)
        const broken = [...links]
        broken[30] = { ...broken[30], wrapped: nonCanonical(broken[30].wrapped) }
        expect(await connectsToHeldKey(key(60), broken, key(1))).toBe(false)
      })

      it("版の数字だけを大きくした鍵・小さくした鍵に、本物の鎖を付けても受け取らない", async () => {
        const links = await chain(3)
        for (const version of [4, 100, 2, Number.MAX_SAFE_INTEGER, 1.5, 0, -1, Number.NaN, Infinity]) {
          expect(await connectsToHeldKey({ ...key(3), version }, links, key(1))).toBe(false)
        }
      })

      it("ほかのグループの鎖、ほかのグループの持ち鍵は受け取らない", async () => {
        const other = await chain(3, OTHER_GROUP)
        expect(await connectsToHeldKey(key(3), other, key(1))).toBe(false)
        expect(await connectsToHeldKey(key(3, OTHER_GROUP), other, key(1))).toBe(false)
        // グループの ID を付け替えただけでは、鎖が開けない
        const moved = { ...key(3, OTHER_GROUP), groupId: GROUP }
        expect(await connectsToHeldKey(moved, other, key(1))).toBe(false)
        const relabeled = { ...key(1, OTHER_GROUP), groupId: GROUP }
        expect(await connectsToHeldKey(key(3), await chain(3), relabeled)).toBe(false)
      })

      it("keyId だけを付け替えた鍵・リンク・持ち鍵は受け取らない", async () => {
        const links = await chain(3)
        const renamed = { ...key(3), keyId: "ZZZZZZZZZZZZZZZZ" }
        expect(await connectsToHeldKey(renamed, links, key(1))).toBe(false)
        expect(await connectsToHeldKey(key(3), [links[0], { ...links[1], keyId: "ZZZZZZZZZZZZZZZZ" }], key(1))).toBe(false)
        expect(await connectsToHeldKey(key(3), links, { ...key(1), keyId: "ZZZZZZZZZZZZZZZZ" })).toBe(false)
        // 同じ版・同じ中身でも ID が違えば、別の鍵
        expect(await connectsToHeldKey({ ...key(1), keyId: "ZZZZZZZZZZZZZZZZ" }, [], key(1))).toBe(false)
      })

      it.each<[string, Partial<PreviousKeyLink>]>([
        ["空の keyId", { keyId: "" }],
        ["区切りの文字を含む keyId", { keyId: "a:b" }],
        ["空の包み", { wrapped: "" }],
        ["本体のない包み", { wrapped: "w1." }],
        ["版の違う印", { wrapped: "w2.AAAA" }],
        ["base64url でない本体", { wrapped: "w1.!!!!" }],
        ["詰め物つき", { wrapped: "w1.AAAA=" }],
        ["短すぎる本体", { wrapped: "w1.AAAAAAAAAAAAAAAAAAAAAA" }],
        ["とても長い本体", { wrapped: `w1.${"A".repeat(200_000)}` }],
      ])("壊れたリンク（%s）は、例外を投げずに受け取らない", async (_, broken) => {
        const [first, second] = await chain(3)
        expect(await connectsToHeldKey(key(3), [{ ...first, ...broken }, second], key(1))).toBe(false)
      })

      it("長さの違う鍵を包んだリンクは、本人の鍵で包んであっても受け取らない", async () => {
        const current = key(2)
        await expect(wrapPreviousKey(current, { ...key(1), raw: forceKind(seq(31, 1)) })).rejects.toMatchObject({ reason: "format" })
        await expect(wrapPreviousKey({ ...current, raw: forceKind(seq(33, 1)) }, key(1))).rejects.toMatchObject({ reason: "format" })
      })

      it("サーバーが公開鍵で作った偽の鍵は、開けても鎖が行き着かないので受け取らない", async () => {
        const forged = generateGroupKey(GROUP, 2)
        const sealed = await sealGroupKey(forged, { userId: USER, publicKey: me.publicKey })
        const opened = await openSealedGroupKey(me, USER, forged, sealed)
        const fakeHeld = { ...key(1), raw: generateGroupKey(GROUP, 1).raw }
        expect(await connectsToHeldKey(opened, [await link(forged, fakeHeld)], key(1))).toBe(false)
      })
    })

    describe("形と長さの境界", () => {
      it.each([0, 1, 16, 31, 33, 64])("鍵でない長さ（%i バイト）の中身を包んだ sealed は断る", async (length) => {
        // 公開鍵を知るサーバーは、中身の長さを自由に作れる
        const forged = await forgeSealed(me.publicKey, seq(length, 1), key(1))
        const open = openSealedGroupKey(me, USER, key(1), forged)
        await expect(open).rejects.toMatchObject({ name: "E2eeCryptoError", reason: "format" })
      })

      it("forgeSealed は本物と同じ形（32 バイトなら開ける）", async () => {
        const forged = await forgeSealed(me.publicKey, seq(32, 3), key(1))
        expect((await openSealedGroupKey(me, USER, key(1), forged)).raw).toEqual(seq(32, 3))
      })

      it("sealed は、切り詰め・継ぎ足し・大文字の印・末尾の改行を断る", async () => {
        const sealed = await sealGroupKey(key(1), { userId: USER, publicKey: me.publicKey })
        const body = fromBase64Url(sealed.slice(3))
        const cut = [0, 1, 64, 65, 66, 65 + 27, body.length - 1].map((n) => `g1.${toBase64Url(body.slice(0, n))}`)
        const longer = `g1.${toBase64Url(Uint8Array.from([...body, 0]))}`
        for (const bad of [...cut, longer, `G1.${sealed.slice(3)}`, `${sealed}\n`, `${sealed}=`, `w1.${sealed.slice(3)}`]) {
          await expect(openSealedGroupKey(me, USER, key(1), bad)).rejects.toBeInstanceOf(E2eeCryptoError)
        }
      })

      it("公開鍵は 65 バイトの圧縮しない点だけ（長い・短い・頭の違うもの・詰め物を断る）", async () => {
        const raw = fromBase64Url(me.publicKey)
        const hybrid = raw.slice()
        hybrid[0] = 6 + (raw[64] & 1)
        const bad = [
          toBase64Url(Uint8Array.from([...raw, 0])),
          toBase64Url(raw.slice(1)),
          toBase64Url(hybrid),
          `${me.publicKey}=`,
          ` ${me.publicKey}`,
          "A".repeat(100_000),
        ]
        for (const publicKey of bad) {
          await expect(importPublicKey(publicKey)).rejects.toMatchObject({ reason: "format" })
          await expect(sealGroupKey(key(1), { userId: USER, publicKey })).rejects.toMatchObject({ reason: "format" })
        }
      })

      it.each(["", "a:b", `${USER}:x`])("利用者の ID に使えない値（%j）では、包まず・証しも合わない", async (userId) => {
        await expect(sealGroupKey(key(1), { userId, publicKey: me.publicKey })).rejects.toMatchObject({ reason: "format" })
        await expect(wrapForSelf(dataKey, userId, key(1))).rejects.toMatchObject({ reason: "format" })
        await expect(confirmationNumber(userId, me.publicKey)).rejects.toMatchObject({ reason: "format" })
        const proof = await memberProof(key(1), USER, me.publicKey)
        expect(await verifyMemberProof(key(1), userId, me.publicKey, proof)).toBe(false)
      })

      it("証しは、1 文字の違い・切り詰め・継ぎ足し・区切りの文字を含む公開鍵で合わない", async () => {
        const proof = await memberProof(key(1), USER, me.publicKey)
        const bytes = fromBase64Url(proof)
        const flipped = bytes.slice()
        flipped[0] ^= 1
        const bad = [
          toBase64Url(flipped),
          toBase64Url(bytes.slice(0, 31)),
          toBase64Url(Uint8Array.from([...bytes, 0])),
          nonCanonical(proof),
          `${proof}=`,
        ]
        for (const value of bad) expect(await verifyMemberProof(key(1), USER, me.publicKey, value)).toBe(false)
        expect(await verifyMemberProof(key(1), USER, `${me.publicKey}:x`, proof)).toBe(false)
        expect(await verifyMemberProof(key(1), USER, "", proof)).toBe(false)
      })

      it("確認番号は、先頭が 0 になる利用者でも 20 桁のまま", async () => {
        let found: string | undefined
        for (let i = 0; i < 300 && !found; i++) {
          const number = await confirmationNumber(`user-${i}`, me.publicKey)
          expect(number).toMatch(/^\d{4}( \d{4}){4}$/)
          if (number.startsWith("0")) found = number
        }
        expect(found).toBeDefined()
      })

      it("QR の文字列は、長すぎる・短い・余りのビットの立つ形・大文字の頭を読まない", () => {
        const text = formatQrInvite(generateQrSecret())
        const prefix = "shopping-memos-join:1:"
        const bad = [
          nonCanonical(text),
          `${text}A`,
          text.slice(0, -1),
          `${text}\n`,
          text.toUpperCase(),
          `${prefix}${toBase64Url(seq(33, 1))}`,
          `${prefix}${prefix}${text.slice(prefix.length)}`,
          `${prefix}${"A".repeat(1_000_000)}`,
          `javascript:${text}`,
        ]
        for (const value of bad) expect(parseQrInvite(value)).toBeNull()
        expect(() => formatQrInvite(seq(31, 0))).toThrow(E2eeCryptoError)
        expect(() => formatQrInvite(seq(33, 0))).toThrow(E2eeCryptoError)
      })

      it("長さの違う秘密からは、照合の値も包みも作らない", async () => {
        for (const length of [0, 16, 31, 33]) {
          await expect(deriveQrLookupValue(seq(length, 1))).rejects.toMatchObject({ reason: "format" })
          await expect(wrapForQr(seq(length, 1), key(1))).rejects.toMatchObject({ reason: "format" })
        }
      })

      it("版が正の整数でない鍵は、どの包みにも入れない", async () => {
        const secret = generateQrSecret()
        for (const version of [0, -1, 1.5, Number.NaN, Infinity, 2 ** 53]) {
          const bad = { ...key(1), version }
          await expect(wrapForSelf(dataKey, USER, bad)).rejects.toMatchObject({ reason: "format" })
          await expect(wrapForQr(secret, bad)).rejects.toMatchObject({ reason: "format" })
          await expect(sealGroupKey(bad, { userId: USER, publicKey: me.publicKey })).rejects.toMatchObject({
            reason: "format",
          })
        }
      })

      it("版 1 の鍵には、前の鍵がない", async () => {
        const [only] = await chain(2)
        await expect(openPreviousKey(key(1), only)).rejects.toMatchObject({ reason: "version" })
      })
    })

    describe("用途の取り違え", () => {
      it("同じ鍵で包んでも、ある用途の包みは別の用途で開けない", async () => {
        const secret = seq(32, 150)
        const ref = key(2)
        const self = await wrapForSelf(dataKey, USER, ref)
        const qr = await wrapForQr(secret, ref)
        const previous = await wrapPreviousKey(ref, key(1))
        const identity = me.wrappedPrivateKey
        const sealed = await sealGroupKey(ref, { userId: USER, publicKey: me.publicKey })
        const all = { self, qr, previous, identity, sealed: `w1.${sealed.slice(3)}` }
        const openers = {
          self: (w: string) => openSelfWrap(dataKey, USER, ref, w),
          qr: (w: string) => openQrWrap(secret, ref, w),
          previous: (w: string) => openPreviousKey(ref, { keyId: key(1).keyId, wrapped: w }),
          identity: (w: string) => openIdentityKey(dataKey, USER, 1, { publicKey: me.publicKey, wrappedPrivateKey: w }),
          account: (w: string) =>
            unwrapKeyBytes(forceKind<WrappingKey<"data">>(dataKey), { userId: USER, kind: "account", ref: "account", target: "data", version: 1 }, w),
        }
        for (const [use, opener] of Object.entries(openers)) {
          for (const [made, wrapped] of Object.entries(all)) {
            if (use === made) await expect(opener(wrapped)).resolves.toBeDefined()
            else await expect(opener(wrapped)).rejects.toMatchObject({ name: "E2eeCryptoError" })
          }
        }
      })

      it("GK・QR の秘密から導く鍵は、用途ごとに別（値の鍵・通行の値・照合の値で、ほかの包みは開けない）", async () => {
        const ref = key(2)
        const secret = seq(32, 150)
        const previous = (await wrapPreviousKey(ref, key(1))).slice(3)
        const qr = (await wrapForQr(secret, ref)).slice(3)
        const raws = [ref.raw, secret, fromBase64Url(await deriveGroupAccessValue(ref))]
        raws.push(fromBase64Url(await deriveQrLookupValue(secret)))
        const candidates = [
          forceKind<DataKey>((await importGroupValueKey(ref)).key),
          ...(await Promise.all(raws.map((r) => importAesKey(forceKind(r))))),
        ]
        for (const candidate of candidates) {
          await expect(openSelfWrap(candidate, USER, ref, `w1.${previous}`)).rejects.toMatchObject({ reason: "decrypt" })
          await expect(openSelfWrap(candidate, USER, ref, `w1.${qr}`)).rejects.toMatchObject({ reason: "decrypt" })
          await expect(wrapDecrypts(candidate, previous, `shopping-memos:w1-group-previous:${GROUP}:${ref.keyId}:2:${key(1).keyId}`)).resolves.toBe(false)
          await expect(wrapDecrypts(candidate, qr, `shopping-memos:w1-group-qr:${GROUP}:${ref.keyId}:2`)).resolves.toBe(false)
        }
      })

      it("グループの値は、鍵の ID・版の印・置き場所を付け替えると解けない", async () => {
        const valueKey = await importGroupValueKey(key(1))
        const value = await encryptValue(valueKey, NAME, "卵")
        const body = value.slice(value.lastIndexOf(".") + 1)
        const personal = { version: 1, key: forceKind<DataKey>(valueKey.key) }
        for (const bad of [`e1.p1.${body}`, `e1.g${key(2).keyId}.${body}`, `e1.g${valueKey.keyId}x.${body}`]) {
          await expect(decryptValue(valueKey, NAME, bad)).rejects.toBeInstanceOf(E2eeCryptoError)
        }
        await expect(decryptValue(personal, NAME, value)).rejects.toMatchObject({ reason: "version" })
        await expect(decryptValue(valueKey, { table: "items", column: "memo", rowId: NAME.rowId }, value)).rejects.toMatchObject({ reason: "decrypt" })
        await expect(decryptValue(valueKey, { table: "tags", column: "name", rowId: NAME.rowId }, value)).rejects.toMatchObject(
          { reason: "decrypt" }
        )
        for (const keyId of ["", "a".repeat(15), "a".repeat(17), "aaaaaaaaaaaaaaa.", "aaaaaaaaaaaaaaa:"]) {
          await expect(encryptValue({ keyId, key: valueKey.key }, NAME, "卵")).rejects.toMatchObject({ reason: "format" })
        }
      })
    })

    it("失敗のエラーに、鍵・秘密・値・利用者の ID は入らない", async () => {
      const ref = key(2)
      const secret = seq(32, 150)
      const sealed = await sealGroupKey(ref, { userId: USER, publicKey: me.publicKey })
      const self = await wrapForSelf(dataKey, USER, ref)
      const value = await encryptValue(await importGroupValueKey(ref), NAME, "ひみつの値")
      const oldKey = await importGroupValueKey(key(1))
      // 1 つずつ呼んですぐ受ける（まとめて作ると、受ける前に失敗したものが拾われない）
      const errors = await Promise.all(
        [
          () => openSealedGroupKey(me, `${USER}x`, ref, sealed),
          () => openSealedGroupKey(me, USER, ref, `g1.${"!".repeat(10)}`),
          () => openSelfWrap(dataKey, `${USER}x`, ref, self),
          () => openQrWrap(secret, ref, self),
          () => openPreviousKey(ref, { keyId: "a:b", wrapped: self }),
          () => openIdentityKey(dataKey, `${USER}x`, 1, me),
          () => decryptValue(oldKey, NAME, value),
          () => sealGroupKey(ref, { userId: USER, publicKey: "AAAA" }),
          () => wrapPreviousKey(ref, key(2)),
        ].map((run) => captured(run()))
      )
      const secrets = [toBase64Url(ref.raw), toBase64Url(secret), USER, me.publicKey, self, sealed, value, "ひみつ"]
      for (const error of errors) {
        expect(error).toBeInstanceOf(E2eeCryptoError)
        const { message, stack, cause } = error as Error
        expect(message).toMatch(/^E2EE crypto error: (format|version|decrypt)$/)
        expect(cause).toBeUndefined()
        const dump = `${message}\n${stack}\n${JSON.stringify(error)}`
        for (const text of secrets) expect(dump).not.toContain(text)
      }
    })
  })
}

/** サーバーにもできる操作: 公開鍵だけを使って、好きな中身の sealed を作る（design.md の D1 の形） */
async function forgeSealed(publicKey: string, plain: Bytes, ref: GroupKey): Promise<string> {
  const ecdh = { name: "ECDH", namedCurve: "P-256" }
  const recipient = fromBase64Url(publicKey)
  const pair = await crypto.subtle.generateKey(ecdh, false, ["deriveBits"])
  const ephemeral = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  const imported = await importPublicKey(publicKey)
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: imported }, pair.privateKey, 256)
  const base = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"])
  const salt = Uint8Array.from([...ephemeral, ...recipient])
  const info = new TextEncoder().encode("shopping-memos/e2ee/group/sealed/v1")
  const sealingKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: new Uint8Array(info) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"]
  )
  const iv = seq(12, 9)
  const aad = new Uint8Array(new TextEncoder().encode(`shopping-memos:g1:${ref.groupId}:${ref.keyId}:${ref.version}:${USER}`))
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, sealingKey, plain)
  )
  return `g1.${toBase64Url(Uint8Array.from([...ephemeral, ...iv, ...encrypted]))}`
}

/** `w1.` の本体を、その鍵と AAD で解けるか */
async function wrapDecrypts(aesKey: CryptoKey, body: string, aad: string): Promise<boolean> {
  const bytes = fromBase64Url(body)
  try {
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new Uint8Array(new TextEncoder().encode(aad)) },
      aesKey,
      bytes.slice(12)
    )
    return true
  } catch {
    return false
  }
}
