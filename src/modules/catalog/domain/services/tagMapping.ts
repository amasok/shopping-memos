/**
 * 商品をグループの間で移すときのタグのつけ替え（#256。catalog「選んだ商品のグループの移動」）
 *
 * タグはグループ（か個人）ごとなので、移動元のタグを名前で移動先のタグに対応させる。
 * 移動先に同じ名前のタグがなければ、作る名前として返す（作るのは呼び出し側）
 */

export interface TagRef {
  id: string
  name: string
}

export interface TagMappingPlan {
  /** 移動元のタグ ID → 名前（移動元のタグの一覧にあるものだけ） */
  sourceNameById: Map<string, string>
  /** 名前 → 移動先のタグ ID（移動先にもうあるもの） */
  targetIdByName: Map<string, string>
  /** 移動先に作る名前（重ならない。最初に出てきた順） */
  missingNames: string[]
}

/**
 * 選んだ商品のタグから、移動先での対応を作る
 * 移動元のタグの一覧にない ID（消えたタグ）は数えない
 */
export function planTagMapping(itemTagIds: Iterable<string>, sourceTags: TagRef[], targetTags: TagRef[]): TagMappingPlan {
  const sourceNameById = new Map(sourceTags.map((tag) => [tag.id, tag.name]))
  const targetIdByName = new Map<string, string>()
  for (const tag of targetTags) {
    if (!targetIdByName.has(tag.name)) targetIdByName.set(tag.name, tag.id)
  }
  const missing = new Set<string>()
  for (const id of itemTagIds) {
    const name = sourceNameById.get(id)
    if (name !== undefined && !targetIdByName.has(name)) missing.add(name)
  }
  return { sourceNameById, targetIdByName, missingNames: [...missing] }
}

/**
 * 1 つの商品のタグを移動先の ID に置き換える
 * 移動先の ID が決まらない名前があれば（作れなかった）、ok を false にする
 */
export function mapItemTagIds(
  tagIds: string[],
  sourceNameById: ReadonlyMap<string, string>,
  targetIdByName: ReadonlyMap<string, string>
): { ok: boolean; tagIds: string[] } {
  const mapped = new Set<string>()
  for (const id of tagIds) {
    const name = sourceNameById.get(id)
    if (name === undefined) continue
    const targetId = targetIdByName.get(name)
    if (targetId === undefined) return { ok: false, tagIds: [] }
    mapped.add(targetId)
  }
  return { ok: true, tagIds: [...mapped] }
}
