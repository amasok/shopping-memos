/**
 * 商品を 1 つずつ送る途中で失敗したことを表す（#259）。
 * 済んだ分を ItemSelector の選択から外し、押し直しで二重に送らないために使う。
 * 新しい商品は入力の順に送るので、済んだ数（先頭から）だけを持つ。
 */
export class PartialSubmitError extends Error {
  constructor(
    readonly doneItemIds: string[],
    readonly doneNewItemCount: number,
    readonly originalError: unknown
  ) {
    super("Some items were not submitted")
    this.name = "PartialSubmitError"
  }
}
