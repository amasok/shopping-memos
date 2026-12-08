import { afterEach, describe, it, expect, vi } from "vitest"
import { hasPlatformAuthenticator, supportsConditionalUI, supportsWebAuthn } from "../webauthnSupport"

type PKC = Parameters<typeof supportsConditionalUI>[0]

describe("webauthnSupport（#61 A5 D5）", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe("supportsWebAuthn", () => {
    it("PublicKeyCredential があれば対応", () => {
      vi.stubGlobal("PublicKeyCredential", function PublicKeyCredential() {})
      expect(supportsWebAuthn()).toBe(true)
    })

    it("PublicKeyCredential がなければ非対応", () => {
      vi.stubGlobal("PublicKeyCredential", undefined)
      expect(supportsWebAuthn()).toBe(false)
    })
  })

  describe("supportsConditionalUI", () => {
    it("isConditionalMediationAvailable が true を返せば対応", async () => {
      const pkc = { isConditionalMediationAvailable: vi.fn().mockResolvedValue(true) } as unknown as PKC
      await expect(supportsConditionalUI(pkc)).resolves.toBe(true)
    })

    it("isConditionalMediationAvailable が false なら非対応", async () => {
      const pkc = { isConditionalMediationAvailable: vi.fn().mockResolvedValue(false) } as unknown as PKC
      await expect(supportsConditionalUI(pkc)).resolves.toBe(false)
    })

    it("isConditionalMediationAvailable がなければ非対応", async () => {
      await expect(supportsConditionalUI({} as unknown as PKC)).resolves.toBe(false)
    })

    it("PublicKeyCredential がなければ非対応", async () => {
      vi.stubGlobal("PublicKeyCredential", undefined)
      await expect(supportsConditionalUI()).resolves.toBe(false)
    })

    it("確かめる処理が失敗したら非対応", async () => {
      const pkc = { isConditionalMediationAvailable: vi.fn().mockRejectedValue(new Error("x")) } as unknown as PKC
      await expect(supportsConditionalUI(pkc)).resolves.toBe(false)
    })
  })

  describe("hasPlatformAuthenticator", () => {
    it("プラットフォームの認証器が使えれば true", async () => {
      const pkc = {
        isUserVerifyingPlatformAuthenticatorAvailable: vi.fn().mockResolvedValue(true),
      } as unknown as PKC
      await expect(hasPlatformAuthenticator(pkc)).resolves.toBe(true)
    })

    it("使えなければ false", async () => {
      const pkc = {
        isUserVerifyingPlatformAuthenticatorAvailable: vi.fn().mockResolvedValue(false),
      } as unknown as PKC
      await expect(hasPlatformAuthenticator(pkc)).resolves.toBe(false)
    })

    it("PublicKeyCredential がなければ false", async () => {
      vi.stubGlobal("PublicKeyCredential", undefined)
      await expect(hasPlatformAuthenticator()).resolves.toBe(false)
    })

    it("確かめる処理が失敗したら false", async () => {
      const pkc = {
        isUserVerifyingPlatformAuthenticatorAvailable: vi.fn().mockRejectedValue(new Error("x")),
      } as unknown as PKC
      await expect(hasPlatformAuthenticator(pkc)).resolves.toBe(false)
    })
  })
})
