"use client"

import { useId, useState } from "react"
import { fieldError, type FieldKind } from "@/modules/e2ee/domain/fieldRules"

export interface FieldRule {
  /** 欄の近くに出す理由。なければ null */
  error: string | null
  errorId: string
  /** 送る前に確かめる。書けない値なら理由を出して false を返す */
  check: (value: string) => boolean
  /** 入力が変わったら理由を消す */
  clear: () => void
  /** 入力欄に付ける属性 */
  inputProps: { "aria-invalid"?: true; "aria-describedby"?: string }
}

/** 名前・メモの入力欄の検証（#299。規則は fieldRules）。理由は FieldError で欄の近くに出す */
export function useFieldRule(kind: FieldKind): FieldRule {
  const errorId = useId()
  const [error, setError] = useState<string | null>(null)
  return {
    error,
    errorId,
    check: (value) => {
      const next = fieldError(kind, value)
      setError(next)
      return next === null
    },
    clear: () => setError(null),
    inputProps: error ? { "aria-invalid": true, "aria-describedby": errorId } : {},
  }
}
