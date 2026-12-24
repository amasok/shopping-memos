/** 全角・半角と大文字・小文字の違いをそろえる */
function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase()
}

/** 名前に query が含まれるかを調べる関数を作る。ひらがなとカタカナは区別する */
export function createNameMatcher(query: string): (name: string) => boolean {
  const needle = normalize(query)
  return (name) => normalize(name).includes(needle)
}
