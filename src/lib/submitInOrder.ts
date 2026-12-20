export interface SubmitInOrderResult<T> {
  /** 送れた ID（送った順） */
  done: T[]
  /** 途中で失敗したか */
  failed: boolean
  /** 失敗したときの例外 */
  error: unknown
}

/**
 * ID を 1 件ずつ順に送り、失敗したらそこで止める（#259・#293）。
 * 済んだ分を返すので、呼び出し側は済んだ ID を選択から外し、押し直しで二重に送らないようにできる。
 */
export async function submitInOrder<T>(
  ids: readonly T[],
  send: (id: T) => Promise<unknown>
): Promise<SubmitInOrderResult<T>> {
  const done: T[] = []
  for (const id of ids) {
    try {
      await send(id)
    } catch (error) {
      return { done, failed: true, error }
    }
    done.push(id)
  }
  return { done, failed: false, error: undefined }
}
