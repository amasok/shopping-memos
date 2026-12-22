import { cn } from "@/lib/utils"

/** 入力欄の近くに出す、書けない理由。理由がなければ何も出さない */
export function FieldError({ id, message, className }: { id: string; message: string | null; className?: string }) {
  if (!message) return null
  return (
    <p id={id} role="alert" data-testid="field-error" className={cn("mt-1.5 text-sm font-medium text-red-600", className)}>
      {message}
    </p>
  )
}
