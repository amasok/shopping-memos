import type { LockManagerLike, LockRequestOptions } from "@/lib/db/syncLock"

const abortError = () => new DOMException("The request was aborted.", "AbortError")

/** jsdom にない Web Locks の代わり（排他だけ。signal と ifAvailable に応じる） */
export class FakeLocks implements LockManagerLike {
  readonly requests: Array<{ name: string; options: LockRequestOptions }> = []
  private readonly held = new Set<string>()
  private readonly waiting = new Map<string, Array<() => void>>()

  async request(
    name: string,
    options: LockRequestOptions,
    callback: (lock: unknown) => Promise<void>
  ): Promise<unknown> {
    this.requests.push({ name, options })
    if (options.signal?.aborted) throw abortError()
    if (this.held.has(name)) {
      if (options.ifAvailable) return callback(null)
      await this.turn(name, options.signal)
    }
    this.held.add(name)
    try {
      return await callback({ name })
    } finally {
      this.release(name)
    }
  }

  /** ほかのページがロックを持ち続ける代わり。戻り値を呼ぶと離す */
  hold(name: string): () => void {
    this.held.add(name)
    return () => this.release(name)
  }

  private turn(name: string, signal?: AbortSignal): Promise<void> {
    const queue = this.waiting.get(name) ?? []
    this.waiting.set(name, queue)
    return new Promise((resolve, reject) => {
      queue.push(resolve)
      signal?.addEventListener("abort", () => {
        const index = queue.indexOf(resolve)
        if (index < 0) return
        queue.splice(index, 1)
        reject(abortError())
      })
    })
  }

  private release(name: string): void {
    // 次に待っている人がいれば、持ったまま渡す
    const next = this.waiting.get(name)?.shift()
    if (next) next()
    else this.held.delete(name)
  }
}
