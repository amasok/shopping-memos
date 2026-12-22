import { generateDataKey, importAesKey, type ValueKey } from "@/modules/e2ee/domain/crypto"

/** テストで使う、個人の値の鍵（#299）。呼ぶたびに別の鍵になる */
export const newValueKey = async (version = 1): Promise<ValueKey> => ({
  version,
  key: await importAesKey(generateDataKey()),
})
