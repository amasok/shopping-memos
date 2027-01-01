/**
 * まとめて追加（#493）の上限と、長い文の切り方。
 * Service Worker（src/lib/sw/shareInbox.ts）も読み込むので、Zod を使う limits.ts とは別のファイルにする
 * （limits.ts を読み込むと、Service Worker が 10 倍以上の大きさになる）
 */
export const PASTE_LIMITS = {
  /** 受け取る文の長さ（UTF-16 の単位） */
  textLength: 20_000,
  /** 1 回に並べる行の数。リストの作成と合わせて、キューの操作は多くても 201 になる */
  rows: 100,
} as const

const LINE_BREAK = /[\n\r\u2028\u2029]/

/** 上限に収めた文 */
export interface ClippedText {
  text: string
  /** 上限を超えた分を捨てたか */
  isClipped: boolean
  /** 最後の行の途中で切れたか（その行は商品にしない） */
  isLastLineCut: boolean
}

/** 先頭の PASTE_LIMITS.textLength 文字だけにする */
export function clipPastedText(source: string): ClippedText {
  const isClipped = source.length > PASTE_LIMITS.textLength
  return {
    text: isClipped ? source.slice(0, PASTE_LIMITS.textLength) : source,
    isClipped,
    isLastLineCut: isClipped && !LINE_BREAK.test(source[PASTE_LIMITS.textLength]),
  }
}
