/** MessageChannel の片方を渡して送れる相手（ページから見た Service Worker、Service Worker から見た画面） */
export interface MessageTarget {
  postMessage(message: unknown, transfer: Transferable[]): void
}

/** 相手に尋ねて答えを待つ。知らないメッセージには答えないので、timeoutMs を過ぎたら undefined */
export function ask(target: MessageTarget, message: { type: string }, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel()
    const finish = (answer: unknown) => {
      clearTimeout(timer)
      port1.close()
      resolve(answer)
    }
    const timer = setTimeout(() => finish(undefined), timeoutMs)
    port1.onmessage = (event) => finish(event.data)
    target.postMessage(message, [port2])
  })
}
