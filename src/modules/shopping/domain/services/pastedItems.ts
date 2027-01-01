import { fieldError } from "@/modules/e2ee/domain/fieldRules"
import { PASTE_LIMITS, type ClippedText } from "@/shared/schemas/pasteLimits"

/**
 * 貼り付けた文・共有された文を、商品の行に分ける（#493。specs/shopping「文を商品の行に分ける」「行の文字を整える」「追加できない行」）
 *
 * 文は信用できない入力なので、名前に使わない文字を除き、名前の決まり（fieldRules）に合わない行は選べないようにする
 */

export interface PastedRow {
  /** 商品の名前。1 回の結果の中で重ならない */
  name: string
  /** 追加できない理由（利用者に出す文）。追加できるなら null */
  error: string | null
}

export interface PastedItems {
  rows: PastedRow[]
  /** PASTE_LIMITS.rows を超えた行を捨てたか */
  hasMoreRows: boolean
}

const LINE_BREAKS = /\r\n|[\n\r\u2028\u2029]/
const CONTROLS = /\p{Cc}/gu
/** 文字の向きを変える書式の文字と、幅のない文字。見た目と違う名前にできるので除く */
const HIDDEN = /[\u200B\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069\uFEFF]/g
/** 先頭の箇条書きの印 1 つ（☑ には、絵文字にする U+FE0F が付くことがある） */
const BULLET = /^(?:[-*]\s+\[[ xX]\]|\[[ xX]\]|[・•]|[☐☑]\uFE0F?|[-*](?=\s))/
const URL_ONLY = /^https?:\/\/\S*$/i

function tidyLine(line: string): string {
  return line.replace(CONTROLS, " ").replace(HIDDEN, "").trimStart().replace(BULLET, "").trim()
}

function rowError(name: string): string | null {
  if (URL_ONLY.test(name)) return "リンクだけの行は追加できません"
  return fieldError("itemName", name)
}

const linesOf = ({ text, isLastLineCut }: ClippedText): string[] => {
  const lines = text.split(LINE_BREAKS)
  return isLastLineCut ? lines.slice(0, -1) : lines
}

/** 途中で切れた最後の行を除いた文（文を直す欄に入れる。切れた行を、次に並べたときに商品にしないため） */
export function withoutCutLine(clipped: ClippedText): string {
  return linesOf(clipped).join("\n")
}

export function parsePastedItems(clipped: ClippedText): PastedItems {
  const names = [...new Set(linesOf(clipped).map(tidyLine).filter((name) => name !== ""))]
  return {
    rows: names.slice(0, PASTE_LIMITS.rows).map((name) => ({ name, error: rowError(name) })),
    hasMoreRows: names.length > PASTE_LIMITS.rows,
  }
}
