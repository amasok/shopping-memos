import { exportAccountKey, importAccountKey } from "../../domain/crypto"
import {
  isUnlockExpired,
  TOUCH_INTERVAL_MS,
  type DeviceKey,
  type DeviceKeyStore,
  type KeySetCopy,
  type UnlockMethod,
} from "../../domain/deviceKey"
import type { OpenedKeys } from "./keyOperations"
import { keyVault } from "./keyVault"

/**
 * この端末に残す鍵の出し入れ（#299 の段階 3。design-local.md）。
 * 画面の読み書きはメモリの鍵（keyVault）を使い、ここは、端末の DB への保存・起動での読み戻し・24 時間の期限を受け持つ。
 * 端末の DB に置けないとき（CryptoKey を保存できないブラウザなど）は、メモリだけで持ち、開くたびに解除する
 */
export function createDeviceKeys(store: DeviceKeyStore, now: () => number = () => Date.now()) {
  /** メモリの鍵と同じものが、端末の DB にもあるか */
  let stored = false
  let savedAt = 0

  const openOf = (userId: string) => {
    const { open } = keyVault.getSnapshot()
    return open?.userId === userId ? open : null
  }

  function adopt(userId: string, key: DeviceKey, lastUsedAt: number, startedAt: string): void {
    const { generation, method, dataKey } = key
    keyVault.setOpen({ userId, generation, method, dataKey, lastUsedAt }, startedAt)
  }

  return {
    /** 開いた鍵をメモリに持ち、端末にも置く。startedAt は、鍵を開き始めたときの keyVault.epoch() */
    async hold(userId: string, opened: OpenedKeys, method: UnlockMethod, startedAt: string): Promise<void> {
      if (startedAt !== keyVault.epoch(userId)) return
      const { generation, dataKey } = opened
      const at = now()
      stored = false
      try {
        const key: DeviceKey = { generation, method, dataKey, lastUsedAt: at }
        const accountKey = method === "persistent" ? importAccountKey(opened.accountKey) : null
        keyVault.setOpen({ userId, generation, method, dataKey, lastUsedAt: at }, startedAt)
        if (accountKey) key.accountKey = await accountKey
        if (startedAt === keyVault.epoch(userId)) await store.write(userId, key)
        // 書いている間にログアウトしていたら（ほかのタブも）、端末にもメモリにも残さない
        if (startedAt !== keyVault.epoch(userId)) {
          if (openOf(userId)?.dataKey === dataKey) keyVault.close()
          await store.remove(userId)
        } else {
          stored = true
          savedAt = at
        }
      } catch {
        // ほかのタブのログアウトで DB が消えて書けなかったときは、メモリにも残さない
        if (startedAt !== keyVault.epoch(userId) && openOf(userId)?.dataKey === dataKey) keyVault.close()
        // 前の鍵（ほかの決め方で置いた AK など）を残さない
        await store.remove(userId).catch(() => {})
      }
    },

    /** 起動したとき、端末に残した鍵を読み戻す。期限が切れていれば消す */
    async restore(userId: string, startedAt: string): Promise<void> {
      try {
        const at = now()
        const kept = await store.expire(userId, at)
        if (!kept || startedAt !== keyVault.epoch(userId) || openOf(userId)) return
        adopt(userId, kept, at, startedAt)
        stored = true
        savedAt = at
        await store.touch(userId, at)
      } catch {
        // 読めない端末では、開き直してもらう
      }
    },

    /**
     * 画面を操作したとき・前に出たときに呼ぶ。期限が切れていれば鍵を消し、切れていなければ最後に使った時刻を進める。
     * ほかのタブで使っていた・消していた・決め方を変えていたときは、端末の DB のほうに合わせる
     */
    async use(userId: string): Promise<void> {
      const open = openOf(userId)
      if (!open) return
      const at = now()
      const expired = isUnlockExpired(open, at)
      if (!expired) {
        keyVault.touch(at)
        if (!stored || Math.abs(at - savedAt) < TOUCH_INTERVAL_MS) return
      }
      const startedAt = keyVault.epoch(userId)
      savedAt = at
      let kept: DeviceKey | null
      try {
        kept = expired ? await store.expire(userId, at) : await store.touch(userId, at)
      } catch {
        // 確かめられないとき、期限が切れていれば閉じる側に倒す
        if (expired && openOf(userId) === open) keyVault.close()
        return
      }
      if (openOf(userId) !== open) return
      if (!kept || startedAt !== keyVault.epoch(userId)) keyVault.close()
      else if (expired || kept.method !== open.method || kept.generation !== open.generation) {
        adopt(userId, kept, at, startedAt)
      }
    },

    /** 暗号の処理に使う鍵。閉じている・期限が切れているときは null */
    currentKey(userId: string): { version: number; key: CryptoKey } | null {
      const open = openOf(userId)
      if (!open || isUnlockExpired(open, now())) return null
      return { version: open.generation, key: open.dataKey }
    },

    /** サーバーの鍵の組と合わなくなった鍵を、メモリからも端末からも捨てる（解除の画面に戻る） */
    async discard(userId: string): Promise<void> {
      if (openOf(userId)) keyVault.close()
      await store.remove(userId).catch(() => {})
    },

    /** パスキーで開けない端末に置いた鍵で開く（包みを変える操作のため）。なければ null */
    async openStored(userId: string): Promise<OpenedKeys | null> {
      const key = await store.read(userId)
      if (key?.method !== "persistent" || !key.accountKey) return null
      const { generation, dataKey } = key
      return { generation, dataKey, accountKey: await exportAccountKey(key.accountKey) }
    },

    /**
     * サーバーの鍵の組を読んだとき、包みの写しを置く。準備の前（作り直しの後）なら copy は null。
     * 世代が上がっていれば、前の世代の鍵は使えないので捨てる
     */
    async rememberKeySet(userId: string, generation: number, copy: KeySetCopy | null): Promise<void> {
      const open = openOf(userId)
      if (open && open.generation < generation) keyVault.close()
      await store.writeKeySet(userId, generation, copy).catch(() => {})
    },

    /** 包みの写し（オフラインでの解除のため） */
    readKeySet: (userId: string): Promise<KeySetCopy | null> => store.readKeySet(userId).catch(() => null),
  }
}

export type DeviceKeys = ReturnType<typeof createDeviceKeys>
