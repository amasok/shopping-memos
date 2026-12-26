// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import { register } from "@/instrumentation"
import {
  canStartGroupEncryption,
  canStartPersonalEncryption,
  dormantPurgeConfig,
  findUnknownSwitches,
  isMcpServerOn,
  minClientRelease,
  warnUnknownSwitchesAtStartup,
} from "../switches"

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("E2EE_START_ENCRYPTION（#388）", () => {
  it.each([undefined, "", "  ", "on", "ON", " on\n"])("%j なら始めてよく、知らせない", (value) => {
    const env = { E2EE_START_ENCRYPTION: value }
    expect(canStartPersonalEncryption(env)).toBe(true)
    expect(findUnknownSwitches(env)).toEqual([])
  })

  it.each(["off", "OFF", "off ", " Off\n"])("%j なら止め、知らせない", (value) => {
    const env = { E2EE_START_ENCRYPTION: value }
    expect(canStartPersonalEncryption(env)).toBe(false)
    expect(findUnknownSwitches(env)).toEqual([])
  })

  it.each(["false", "true", "0", "of", '"off"', "on off"])("知らない値の %j では止め、名前を知らせる", (value) => {
    const env = { E2EE_START_ENCRYPTION: value }
    expect(canStartPersonalEncryption(env)).toBe(false)
    expect(findUnknownSwitches(env)).toEqual(["E2EE_START_ENCRYPTION"])
  })
})

describe.each([
  ["E2EE_GROUP_ENCRYPTION", canStartGroupEncryption],
  ["MCP_SERVER", isMcpServerOn],
])("%s（#388・#304）", (name, isOn) => {
  it("on と完全に一致するときだけ始める", () => {
    const env = { [name]: "on" }
    expect(isOn(env)).toBe(true)
    expect(findUnknownSwitches(env)).toEqual([])
  })

  it.each([undefined, "", " ", "off", "OFF", "off "])("%j なら始めず、知らせない", (value) => {
    const env = { [name]: value }
    expect(isOn(env)).toBe(false)
    expect(findUnknownSwitches(env)).toEqual([])
  })

  it.each(["ON", " on ", "on\n", "true", "1", "false"])("%j でも始めず、名前を知らせる", (value) => {
    const env = { [name]: value }
    expect(isOn(env)).toBe(false)
    expect(findUnknownSwitches(env)).toEqual([name])
  })
})

describe("MIN_CLIENT_RELEASE（#388）", () => {
  it.each([
    [undefined, 0],
    ["", 0],
    ["0", 0],
    ["1700000000000", 1700000000000],
    [" 1700000000000\n", 1700000000000],
  ])("%j は %d と読み、知らせない", (value, expected) => {
    const env = { MIN_CLIENT_RELEASE: value }
    expect(minClientRelease(env)).toBe(expected)
    expect(findUnknownSwitches(env)).toEqual([])
  })

  it.each(["abc", "1,700,000,000,000", "2026-12-24"])("数でない %j は 0 と読み、名前を知らせる", (value) => {
    const env = { MIN_CLIENT_RELEASE: value }
    expect(minClientRelease(env)).toBe(0)
    expect(findUnknownSwitches(env)).toEqual(["MIN_CLIENT_RELEASE"])
  })

  it.each(["-1", "1.5", "Infinity"])("リリース番号にならない %j は名前を知らせる", (value) => {
    expect(findUnknownSwitches({ MIN_CLIENT_RELEASE: value })).toEqual(["MIN_CLIENT_RELEASE"])
  })
})

describe("DORMANT_PERSONAL_DATA_DAYS・DORMANT_PURGE_START（#299 の段階 6）", () => {
  const env = (days?: string, start?: string) => ({ DORMANT_PERSONAL_DATA_DAYS: days, DORMANT_PURGE_START: start })

  it.each([
    ["180", 180],
    [" 180\n", 180],
    ["31", 31],
    ["3650", 3650],
  ])("日数 %j は %d 日と読み、開始日は日本時間の 0 時にする", (value, days) => {
    expect(dormantPurgeConfig(env(value, "2027-01-10"))).toEqual({ days, startsAt: new Date("2027-01-09T15:00:00Z") })
    expect(findUnknownSwitches(env(value, "2027-01-10"))).toEqual([])
  })

  it.each([undefined, "", "0"])("日数が %j なら消さず、知らせない", (value) => {
    expect(dormantPurgeConfig(env(value, "2027-01-10"))).toBeNull()
    expect(findUnknownSwitches(env(value, "2027-01-10"))).toEqual([])
  })

  it("開始日がなければ消さず、知らせない", () => {
    expect(dormantPurgeConfig(env("180"))).toBeNull()
    expect(findUnknownSwitches(env("180"))).toEqual([])
  })

  // 30 日以下では、30 日前の知らせの時期が、最後に使った日より前になる
  it.each(["30", "1", "-180", "180.5", "1e3", "0x100", "180日", "3651", "99999"])("日数が %j なら消さず、名前を知らせる", (value) => {
    expect(dormantPurgeConfig(env(value, "2027-01-10"))).toBeNull()
    expect(findUnknownSwitches(env(value, "2027-01-10"))).toEqual(["DORMANT_PERSONAL_DATA_DAYS"])
  })

  it.each(["2027-02-30", "2027-1-1", "2027/01/10", "2027-01-10T00:00:00Z", "20270110", "x"])(
    "開始日が %j なら消さず、名前を知らせる",
    (value) => {
      expect(dormantPurgeConfig(env("180", value))).toBeNull()
      expect(findUnknownSwitches(env("180", value))).toEqual(["DORMANT_PURGE_START"])
    }
  )
})

describe("起動時の知らせ（#388）", () => {
  it("名前だけを 1 回で知らせ、値は出さない", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    warnUnknownSwitchesAtStartup({
      E2EE_START_ENCRYPTION: "pasted-secret-1",
      E2EE_GROUP_ENCRYPTION: "pasted-secret-2",
      MIN_CLIENT_RELEASE: "pasted-secret-3",
    })
    expect(warn.mock.calls).toEqual([
      ["[env] スイッチの値が正しくありません: E2EE_START_ENCRYPTION, E2EE_GROUP_ENCRYPTION, MIN_CLIENT_RELEASE"],
    ])
  })

  it("正しい値なら何も出さない", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    warnUnknownSwitchesAtStartup({ E2EE_START_ENCRYPTION: "off", E2EE_GROUP_ENCRYPTION: "on" })
    expect(warn).not.toHaveBeenCalled()
  })

  it("register は、書き間違いを知らせても起動を止めない", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.stubEnv("NEXT_RUNTIME", "nodejs")
    vi.stubEnv("E2EE_START_ENCRYPTION", "false")
    await expect(register()).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("E2EE_START_ENCRYPTION"))
  })
})
