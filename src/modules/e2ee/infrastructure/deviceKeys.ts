import { createDeviceKeys } from "../application/client/deviceKeys"
import { deviceKeyStore } from "./deviceKeyStore"

/** このタブで使う、端末の鍵の出し入れ */
export const deviceKeys = createDeviceKeys(deviceKeyStore)
