/**
 * ゲストのデータの取り込みで、タグを名前でまとめる（#298 の D5。sync「ゲストのデータの取り込みでのタグのまとめ」）
 *
 * 自分の個人のタグの名前を先に、ゲストのタグを並びの順に見て、名前ごとに最初の ID を使う。
 * - 同じ名前の自分のタグがあるゲストのタグは送らず、その ID に付け替える
 * - 自分のタグにない名前でも、ゲストに同じ名前のタグが 2 つ以上あれば、最初の 1 つだけを送り、ほかはその ID に付け替える
 *
 * 名前は完全一致で比べる（サーバーがしていたまとめと同じ）。端末だけで動く純粋関数（E2EE ではサーバーは名前を読めない）
 */

export interface NamedTag {
  id: string
  name: string
}

export interface GuestTagMergePlan<T extends NamedTag> {
  /** sync.merge で送るゲストのタグ */
  tagsToSend: T[]
  /** 送らないゲストのタグの ID → 付け替える先の ID */
  tagIdMap: Map<string, string>
}

export function planGuestTagMerge<T extends NamedTag>(guestTags: readonly T[], ownTags: readonly NamedTag[]): GuestTagMergePlan<T> {
  const idByName = new Map<string, string>()
  for (const tag of ownTags) {
    if (!idByName.has(tag.name)) idByName.set(tag.name, tag.id)
  }
  const tagsToSend: T[] = []
  const tagIdMap = new Map<string, string>()
  for (const tag of guestTags) {
    const existing = idByName.get(tag.name)
    if (existing !== undefined) {
      tagIdMap.set(tag.id, existing)
      continue
    }
    idByName.set(tag.name, tag.id)
    tagsToSend.push(tag)
  }
  return { tagsToSend, tagIdMap }
}
