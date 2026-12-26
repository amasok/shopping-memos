/**
 * 値や鍵に、種類の印（e2ee の domain/crypto/kinds.ts）を無理に付ける。決まった値の鍵と、
 * わざと取り違えて「実行時にも断る」ことを確かめるテストだけで使う。種類は、渡す先の引数の型で決まる
 */
export const forceKind = <T extends string | Uint8Array<ArrayBuffer> | CryptoKey>(
  value: string | Uint8Array<ArrayBuffer> | CryptoKey
): T => value as T
