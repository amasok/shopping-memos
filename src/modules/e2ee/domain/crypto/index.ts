/** 個人のデータの E2EE の暗号の部品（#299）。WebCrypto だけを使い、ブラウザと Node の両方で動く */
export { E2eeCryptoError, fromBase64Url, toBase64Url, type Bytes } from "./bytes"
export type { WrapContext } from "./aad"
export { generateDeviceCopyKey, openDeviceCopy, sealDeviceCopy } from "./deviceCopy"
export {
  deriveAuthKey,
  derivePasskeyKek,
  deriveRecoveryKek,
  deriveWrapKey,
  exportAccountKey,
  generateAccountKey,
  generateDataKey,
  hashAuthKey,
  importAccountKey,
  importAesKey,
} from "./keys"
export { decryptValue, encryptValue, type ValueKey } from "./value"
export { unwrapKeyBytes, wrapKeyBytes } from "./wrap"
export {
  generateRecoveryKey,
  matchesRecoveryKeyEnd,
  parseRecoveryKey,
  RECOVERY_CONFIRM_CHARS,
} from "./recoveryKey"
