// @vitest-environment node
import { describe, expect, expectTypeOf, it } from "vitest"
import type { E2eeCell } from "../../encryptedColumns"
import {
  decryptValue,
  deriveAuthKey,
  deriveMcpKek,
  deriveMcpRequestKey,
  derivePasskeyKek,
  deriveRecoveryKek,
  deriveWrapKey,
  encryptValue,
  exportAccountKey,
  generateAccountKey,
  generateDataKey,
  generateGroupKey,
  groupKeyOf,
  importAccountKey,
  importAesKey,
  importGroupValueKey,
  openDeviceCopy,
  openSelfWrap,
  sealDeviceCopy,
  unwrapKeyBytes,
  wrapForQr,
  wrapForSelf,
  wrapKeyBytes,
  type AccountKeyBytes,
  type Bytes,
  type DataKey,
  type DataKeyBytes,
  type DeviceCopyKey,
  type GroupDataKey,
  type GroupKey,
  type GroupKeyBytes,
  type McpRequestKey,
  type OpenedValue,
  type SealedValue,
  type StoredAccountKey,
  type ValueKey,
  type WrapContext,
  type WrappingKey,
} from ".."

/**
 * 平文・暗号化した値・鍵の取り違えが、型検査で止まること（#388）。確かめるのは `npm run typecheck` で、
 * 止まらなくなると、使われない @ts-expect-error が誤りになる。misuse の中は型だけを見るもので、呼ばない
 */
interface Kinds {
  sealed: SealedValue
  opened: OpenedValue
  text: string
  accountKey: AccountKeyBytes
  dataKeyBytes: DataKeyBytes
  groupKeyBytes: GroupKeyBytes
  secret: Bytes
  dataKey: DataKey
  groupDataKey: GroupDataKey
  wrapsAccount: WrappingKey<"account">
  wrapsData: WrappingKey<"data">
  stored: StoredAccountKey
  copyKey: DeviceCopyKey
  requestKey: McpRequestKey
  unmarked: CryptoKey
  valueKey: ValueKey
  groupKey: GroupKey
}

const USER = "11111111-1111-4111-8111-111111111111"
const CELL: E2eeCell = { table: "items", column: "name", rowId: "22222222-2222-4222-8222-222222222222" }
const WRAP: WrapContext = { userId: USER, kind: "account", ref: "account", target: "data", version: 1 }

/** 型だけを見る。渡した関数は呼ばない */
const misuse = (check: (kinds: Kinds) => unknown[]) => expect(check).toBeTypeOf("function")

describe("値の取り違え", () => {
  it("暗号化した値は、平文としてもう一度暗号化できない", () => {
    misuse(({ valueKey, sealed }) => [
      // @ts-expect-error 暗号化した値は平文ではない
      encryptValue(valueKey, CELL, sealed),
    ])
  })

  it("解いた平文は、暗号化した値として解けない", () => {
    misuse(({ valueKey, opened }) => [
      // @ts-expect-error 平文は暗号化した値ではない
      decryptValue(valueKey, CELL, opened),
    ])
  })

  it("平文や印のない文字列は、暗号化した値の型に入らない", () => {
    expectTypeOf<OpenedValue>().not.toExtend<SealedValue>()
    expectTypeOf<SealedValue>().not.toExtend<OpenedValue>()
    expectTypeOf<string>().not.toExtend<SealedValue>()
  })

  it("印のない文字列（入力・DB の値）と、向きの合う値は渡せる", () => {
    misuse(({ valueKey, sealed, opened, text }) => [
      encryptValue(valueKey, CELL, text),
      encryptValue(valueKey, CELL, opened),
      decryptValue(valueKey, CELL, text),
      decryptValue(valueKey, CELL, sealed),
    ])
  })
})

describe("WebCrypto の鍵の取り違え", () => {
  it("個人の値の鍵には、個人のデータの鍵だけを渡せる", () => {
    misuse(({ groupDataKey, wrapsData, wrapsAccount, stored, copyKey, requestKey, unmarked, text }) => [
      // @ts-expect-error グループの鍵
      encryptValue({ version: 1, key: groupDataKey }, CELL, text),
      // @ts-expect-error DK を包む鍵
      encryptValue({ version: 1, key: wrapsData }, CELL, text),
      // @ts-expect-error AK を包む鍵
      encryptValue({ version: 1, key: wrapsAccount }, CELL, text),
      // @ts-expect-error 端末に置く AK
      encryptValue({ version: 1, key: stored }, CELL, text),
      // @ts-expect-error 写しの鍵
      encryptValue({ version: 1, key: copyKey }, CELL, text),
      // @ts-expect-error 要求の ID の鍵
      encryptValue({ version: 1, key: requestKey }, CELL, text),
      // @ts-expect-error 種類のわからない鍵
      encryptValue({ version: 1, key: unmarked }, CELL, text),
    ])
  })

  it("グループの値の鍵に、個人のデータの鍵を渡せない", () => {
    misuse(({ dataKey, text }) => [
      // @ts-expect-error 個人の鍵で、グループの値を作る
      encryptValue({ keyId: "AAAAAAAAAAAAAAA1", key: dataKey }, CELL, text),
      // @ts-expect-error 個人の鍵で、グループの値を解く
      decryptValue({ keyId: "AAAAAAAAAAAAAAA1", key: dataKey }, CELL, text),
    ])
  })

  it("本人あての包みには、個人のデータの鍵だけを渡せる", () => {
    misuse(({ groupDataKey, wrapsData, groupKey }) => [
      // @ts-expect-error グループの値の鍵
      wrapForSelf(groupDataKey, USER, groupKey),
      // @ts-expect-error DK を包む鍵
      openSelfWrap(wrapsData, USER, groupKey, "w1."),
    ])
  })

  it("写しの鍵・端末に置く AK の代わりに、個人のデータの鍵を渡せない", () => {
    misuse(({ dataKey }) => [
      // @ts-expect-error 写しは、写しの鍵だけで暗号化する
      sealDeviceCopy(dataKey, USER, "{}"),
      // @ts-expect-error 写しは、写しの鍵だけで解く
      openDeviceCopy(dataKey, USER, new Uint8Array(32)),
      // @ts-expect-error 取り出せるのは、端末に置く AK だけ
      exportAccountKey(dataKey),
    ])
  })
})

describe("生の鍵と、包む鍵の取り違え", () => {
  it("AK・DK・GK・ほかの秘密を、互いの代わりに渡せない", () => {
    misuse(({ accountKey, dataKeyBytes, groupKeyBytes, secret }) => [
      // @ts-expect-error AK を DK として
      importAesKey(accountKey),
      // @ts-expect-error GK を DK として
      importAesKey(groupKeyBytes),
      // @ts-expect-error 種類のわからない 32 バイト
      importAesKey(secret),
      // @ts-expect-error DK を AK として
      importAccountKey(dataKeyBytes),
      // @ts-expect-error DK から、DK を包む鍵を導く
      deriveWrapKey(dataKeyBytes, USER),
      // @ts-expect-error DK から、サーバーに送る証しを導く
      deriveAuthKey(dataKeyBytes, USER),
      // @ts-expect-error AK から、要求の ID の鍵を導く
      deriveMcpRequestKey(accountKey, USER),
    ])
  })

  it("AK・DK・GK を、PRF の値・復旧キー・トークンや QR の秘密として渡せない", () => {
    misuse(({ accountKey, dataKeyBytes, groupKeyBytes, groupKey }) => [
      // @ts-expect-error AK を PRF の値として
      derivePasskeyKek(accountKey, USER),
      // @ts-expect-error DK を復旧キーとして
      deriveRecoveryKek(dataKeyBytes, USER),
      // @ts-expect-error DK をトークンの秘密として
      deriveMcpKek(dataKeyBytes, USER),
      // @ts-expect-error GK を QR の秘密として
      wrapForQr(groupKeyBytes, groupKey),
      // @ts-expect-error DK をグループの鍵にする
      groupKeyOf(groupKey, dataKeyBytes),
    ])
  })

  it("包む鍵は、決まった種類の鍵だけを包む", () => {
    misuse(({ wrapsAccount, wrapsData, dataKey, accountKey, dataKeyBytes, groupKeyBytes, secret }) => [
      wrapKeyBytes(wrapsAccount, WRAP, accountKey),
      wrapKeyBytes(wrapsData, WRAP, dataKeyBytes),
      // @ts-expect-error AK を包む鍵で DK を包む
      wrapKeyBytes(wrapsAccount, WRAP, dataKeyBytes),
      // @ts-expect-error DK を包む鍵で AK を包む
      wrapKeyBytes(wrapsData, WRAP, accountKey),
      // @ts-expect-error DK を包む鍵で GK を包む
      wrapKeyBytes(wrapsData, WRAP, groupKeyBytes),
      // @ts-expect-error 種類のわからない 32 バイトを包む
      wrapKeyBytes(wrapsData, WRAP, secret),
      // @ts-expect-error 値の鍵で鍵を包む
      wrapKeyBytes(dataKey, WRAP, dataKeyBytes),
      // @ts-expect-error 値の鍵で包みを開く
      unwrapKeyBytes(dataKey, WRAP, "w1."),
    ])
  })

  it("一部を取り出した鍵は、鍵の型に入らない。全体の写しは入る", () => {
    misuse(({ dataKeyBytes }) => [
      importAesKey(dataKeyBytes.slice()),
      // @ts-expect-error 先頭の 16 バイトは DK ではない
      importAesKey(dataKeyBytes.slice(0, 16)),
    ])
  })
})

describe("作る関数・解く関数が返す種類", () => {
  it("値を暗号化して解くと、印の付いた値が返り、中身は変わらない", async () => {
    const key = { version: 1, key: await importAesKey(generateDataKey()) }
    const sealed = await encryptValue(key, CELL, "牛乳")
    expectTypeOf(sealed).toEqualTypeOf<SealedValue>()
    const opened = await decryptValue(key, CELL, sealed)
    expectTypeOf(opened).toEqualTypeOf<OpenedValue>()
    expect(opened).toBe("牛乳")
  })

  it("包みを開くと、包む鍵が包む種類の鍵が返る", async () => {
    const accountKey = generateAccountKey()
    const dataKey = generateDataKey()
    const wrappingKey = await deriveWrapKey(accountKey, USER)
    const opened = await unwrapKeyBytes(wrappingKey, WRAP, await wrapKeyBytes(wrappingKey, WRAP, dataKey))
    expectTypeOf(opened).toEqualTypeOf<DataKeyBytes>()
    expect(opened).toEqual(dataKey)
  })

  it("groupKeyOf は、決まった 4 つの項目だけのグループの鍵を作る", async () => {
    const made = generateGroupKey("55555555-5555-4555-8555-555555555555", 1)
    const { raw, ...ref } = made
    const secret: Bytes = Uint8Array.from(raw)
    const groupKey = groupKeyOf({ ...ref, extra: "x" } as typeof ref, secret)
    expect(groupKey).toEqual(made)
    expect(groupKey.raw).toBe(secret)
    expectTypeOf((await importGroupValueKey(groupKey)).key).toEqualTypeOf<GroupDataKey>()
  })
})
