/**
 * テストで「もう何も起きない」ところまで進める道具（#386）。
 * 時間で待つと、遅い機械では足りず、速い機械では無駄になるので、起きうる処理が終わったことを待つ
 */

/** vi.useFakeTimers で差し替えられる前のもの（時計を止めたテストでも使えるように） */
const realSetTimeout = globalThis.setTimeout

/**
 * 待ちのない Promise の続きを、つながっている分も含めて全部流す（タイマーの番は、Promise の続きがなくなってから来る）。
 * IndexedDB・通信・Web Crypto のように外の完了を待つ処理は、これでは終わらない。それらは trackWork か、処理そのものの完了で待つ
 */
export function flushPromises(): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, 0))
}

/** 関数の呼び出しを数え、全部が終わるのを待てるようにする（後始末の列のように、テストから Promise を受け取れない処理のため） */
export function trackWork() {
  const running = new Set<Promise<unknown>>()
  return {
    /** fn を、終わるまで数える形に包む */
    track<Args extends unknown[], Result>(fn: (...args: Args) => Promise<Result>) {
      return (...args: Args): Promise<Result> => {
        const work = fn(...args)
        const end = () => void running.delete(work)
        running.add(work)
        work.then(end, end)
        return work
      }
    },
    /** 走っているものと、その続きで始まるものが、全部終わるまで待つ */
    async idle(): Promise<void> {
      do {
        await Promise.allSettled(running)
        await flushPromises()
      } while (running.size > 0)
    },
  }
}
