import { deriveMcpRequestKey, generateDataKey, importAesKey, type ValueKey } from "@/modules/e2ee/domain/crypto"

/** テストで使う、個人の値の鍵（#299）。呼ぶたびに別の鍵になる */
export const newValueKey = async (version = 1): Promise<ValueKey> => ({
  version,
  key: await importAesKey(generateDataKey()),
})

/** テストで使う、エージェントの要求の ID を作る鍵（#304）。呼ぶたびに別の鍵になる */
export const newRequestKey = (): Promise<CryptoKey> => deriveMcpRequestKey(generateDataKey(), crypto.randomUUID())
