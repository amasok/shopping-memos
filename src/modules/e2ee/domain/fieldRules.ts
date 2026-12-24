import { E1_PREFIX } from "@/shared/schemas/e2ee"
import { TEXT_LIMITS } from "@/shared/schemas/limits"
import { UNREADABLE_TEXT } from "./encryptedColumns"

/**
 * 名前・メモ・購入場所を端末で書く前の検証（#299。specs/e2ee「名前の検証は端末でする」）
 *
 * 値を暗号化するとサーバーは中身を確かめられないので、端末のリポジトリ（infrastructure/local）と入力の画面が、
 * ゲストでもログイン中でもこの関数で確かめる。文字数は今の上限と同じ UTF-16 の単位で数える
 */

export type FieldKind = "itemName" | "listName" | "listItemName" | "tagName" | "groupName" | "memo" | "location"

const LABELS: Record<FieldKind, string> = {
  itemName: "商品名",
  listName: "リスト名",
  listItemName: "商品名",
  tagName: "タグ名",
  groupName: "グループ名",
  memo: "メモ",
  location: "購入場所",
}

/** 空にできる欄（名前ではないもの） */
const OPTIONAL: ReadonlySet<FieldKind> = new Set(["memo", "location"])

const CONTROL = /\p{Cc}/u
/** メモで使える制御文字（改行とタブ） */
const MEMO_CONTROLS = /[\r\n\t]/g
/** 見えない文字（書式の文字と空白） */
const INVISIBLE = /[\p{Cf}\s]/gu

/** 書けない理由（利用者に出す文。値は含めない）。書けるなら null */
export function fieldError(kind: FieldKind, value: string): string | null {
  const label = LABELS[kind]
  if (!OPTIONAL.has(kind)) {
    if (value.trim() === "") return `${label}を入力してください`
    if (value.replace(INVISIBLE, "") === "") return `見えない文字だけの${label}は使えません`
  }
  if (value.length > TEXT_LIMITS[kind]) return `${label}は ${TEXT_LIMITS[kind]} 文字までです`
  if (CONTROL.test(kind === "memo" ? value.replace(MEMO_CONTROLS, "") : value)) return `${label}に使えない文字が含まれています`
  // 平文なのに暗号化した値の印で始まるものは、サーバーが断り、端末も解けない値として扱うので書かない
  if (value.trim().startsWith(E1_PREFIX)) return `この形の${label}は使えません`
  // 解けなかった値の代わりの文字を、本当の値として書き戻さない
  if (value.trim() === UNREADABLE_TEXT) return `読めない値は${label}に使えません`
  return null
}

/** 決まりに合わない値を書こうとした（message は利用者に出せる文） */
export class FieldRuleError extends Error {
  constructor(
    readonly kind: FieldKind,
    message: string
  ) {
    super(message)
    this.name = "FieldRuleError"
  }
}

/** 書けない値なら FieldRuleError を投げる。値がない（変えない）ときは何もしない */
export function assertField(kind: FieldKind, value: string | null | undefined): void {
  if (value === null || value === undefined) return
  const message = fieldError(kind, value)
  if (message !== null) throw new FieldRuleError(kind, message)
}
