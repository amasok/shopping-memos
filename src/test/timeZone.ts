import { onTestFinished, vi } from "vitest"

/** このテストの間だけ、端末の時刻帯を変える（既定は、日本より 16〜17 時間遅い所） */
export function setDeviceTimeZone(timeZone = "America/Los_Angeles"): void {
  vi.stubEnv("TZ", timeZone)
  onTestFinished(() => void vi.unstubAllEnvs())
}
