/** E2EE の暗号の部品（個人のデータ #299・グループのデータ #300）。WebCrypto だけを使い、ブラウザと Node の両方で動く */
export { E2eeCryptoError, fromBase64Url, toBase64Url, type Bytes } from "./bytes"
export type { GroupKeyRef, WrapContext } from "./aad"
export { confirmationNumber } from "./confirmationNumber"
export { generateDeviceCopyKey, openDeviceCopy, sealDeviceCopy } from "./deviceCopy"
export {
  deriveAuthKey,
  deriveMcpKek,
  deriveMcpProof,
  deriveMcpRequestKey,
  derivePasskeyKek,
  deriveRecoveryKek,
  deriveWrapKey,
  exportAccountKey,
  generateAccountKey,
  generateDataKey,
  hashAuthKey,
  hashSecretValue,
  importAccountKey,
  importAesKey,
} from "./keys"
export type {
  AccountKeyBytes,
  DataKey,
  DataKeyBytes,
  DeviceCopyKey,
  GroupDataKey,
  GroupKeyBytes,
  McpRequestKey,
  OpenedValue,
  PlainText,
  SealedText,
  SealedValue,
  SecretBytes,
  StoredAccountKey,
  WrappingKey,
} from "./kinds"
export {
  connectsToHeldKey,
  deriveGroupAccessValue,
  generateGroupKey,
  groupKeyOf,
  importGroupValueKey,
  memberProof,
  openPreviousKey,
  openSelfWrap,
  verifyMemberProof,
  wrapForSelf,
  wrapPreviousKey,
  type GroupKey,
  type PreviousKeyLink,
} from "./groupKey"
export { openChain, wipe } from "./groupChain"
export { generateIdentityKey, importPublicKey, openIdentityKey, type IdentityKey } from "./identityKey"
export { deriveQrLookupValue, formatQrInvite, generateQrSecret, openQrWrap, parseQrInvite, wrapForQr } from "./qrInvite"
export { openSealedGroupKey, sealGroupKey } from "./sealedKey"
export { decryptValue, encryptValue, type GroupValueKey, type ValueKey } from "./value"
export { unwrapKeyBytes, wrapKeyBytes } from "./wrap"
export {
  generateRecoveryKey,
  matchesRecoveryKeyEnd,
  parseRecoveryKey,
  RECOVERY_CONFIRM_CHARS,
} from "./recoveryKey"
