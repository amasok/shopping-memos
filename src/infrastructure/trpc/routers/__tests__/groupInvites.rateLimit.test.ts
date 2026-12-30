// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"

/** QR コードの読み取りの、送信元 IP ごとの回数の制限（#239・#300）。入力の検証より前に数えるので、DB には触れない */
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/db/drizzle/client", () => ({ db: {} }))

import { clientIpKey } from "@/infrastructure/http/clientIp"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { groupInvitesRouter } from "../groupInvites"

/** createContext と同じく、ヘッダから取ったキーを context に入れる。入力は形が違うので、数えた後に断られる */
const openQr = (userId: string, ip: string) =>
  groupInvitesRouter
    .createCaller({ userId, clientIp: clientIpKey(new Headers({ "x-real-ip": ip })) })
    .openQr({} as never)

beforeEach(() => resetRateLimiters())

describe("groupInvites.openQr: 送信元 IP の回数の制限", () => {
  it("同じ IP から別々のユーザーで 1 時間に 30 回を超えると断り、別の IP は断らない", async () => {
    for (let i = 0; i < 30; i++) {
      await expect(openQr(`user-${i}`, "198.51.100.7")).rejects.toMatchObject({ code: "BAD_REQUEST" })
    }
    await expect(openQr("user-30", "198.51.100.7")).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: "リクエストが多すぎます。しばらくしてからお試しください",
    })
    await expect(openQr("user-31", "198.51.100.8")).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("同じ /64 の IPv6 アドレスは同じ回数として数える", async () => {
    for (let i = 0; i < 30; i++) {
      const ip = i % 2 ? "2001:db8:1:2::1" : "2001:db8:1:2:ffff::9"
      await expect(openQr(`user-${i}`, ip)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    }
    await expect(openQr("user-x", "2001:db8:1:2::5")).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
    await expect(openQr("user-y", "2001:db8:1:3::1")).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })
})
