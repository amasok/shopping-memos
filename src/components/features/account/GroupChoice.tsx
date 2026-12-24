"use client"

import { DELETION_MESSAGES } from "./messages"

export interface DeletionGroup {
  groupId: string
  role: string
  isEncrypted: boolean
  isLastKeyHolder: boolean
  /** 本人を除いたメンバー */
  members: { userId: string; name: string; holdsKey: boolean }[]
}

/** 画面で選んでいる途中の行き先。相手を選ぶ前は successorId がない */
export type DraftChoice = { action: "transfer"; successorId?: string } | { action: "delete" }

/** 選んだ内容の足りないところ。gone は、選んだ相手がもうメンバーでない */
export function choiceProblem(group: DeletionGroup, choice: DraftChoice | undefined): "missing" | "gone" | null {
  if (choice?.action === "delete") return null
  if (!choice?.successorId) return "missing"
  return group.members.some(({ userId }) => userId === choice.successorId) ? null : "gone"
}

const radioRow = "flex min-h-11 cursor-pointer items-center gap-3 py-1.5 text-gray-900"
const radioInput = "h-5 w-5 shrink-0 accent-[var(--theme-primary)]"

/** オーナーのグループ 1 つの行き先（引き継ぐ相手か、消すか）を選ぶ（#360） */
export function GroupChoice({
  group,
  name,
  choice,
  onChange,
  showMissing,
  disabled,
}: {
  group: DeletionGroup
  name: string
  choice: DraftChoice | undefined
  onChange: (choice: DraftChoice) => void
  /** 申し込もうとした後か（選び漏れを示す） */
  showMissing: boolean
  disabled: boolean
}) {
  const problem = choiceProblem(group, choice)
  const isInvalid = problem === "gone" || (problem === "missing" && showMissing)
  const errorId = `deletion-choice-error-${group.groupId}`
  /** 1 人しかいなければ、その人に決まる */
  const onlyMember = group.members.length === 1 ? group.members[0].userId : undefined

  return (
    <fieldset
      disabled={disabled}
      aria-describedby={isInvalid ? errorId : undefined}
      className={`rounded-lg border-2 p-3 ${isInvalid ? "border-red-500" : "border-gray-200"}`}
      data-testid={`deletion-choice-${group.groupId}`}
      data-invalid={isInvalid || undefined}
    >
      <legend className="max-w-full break-words px-1 text-base font-bold text-gray-900">{name}</legend>
      <label className={radioRow}>
        <input
          type="radio"
          name={`deletion-action-${group.groupId}`}
          className={radioInput}
          checked={choice?.action === "transfer"}
          onChange={() => onChange({ action: "transfer", successorId: onlyMember })}
          data-testid={`deletion-transfer-${group.groupId}`}
        />
        <span className="text-sm leading-snug">ほかのメンバーに引き継ぐ（消える日まで、オーナーはあなたのままです）</span>
      </label>
      {choice?.action === "transfer" && (
        <ul className="mb-2 ml-8 divide-y divide-gray-100 rounded-lg bg-gray-50 px-3">
          {group.members.map((member) => (
            <li key={member.userId}>
              <label className={radioRow}>
                <input
                  type="radio"
                  name={`deletion-successor-${group.groupId}`}
                  className={radioInput}
                  checked={choice.successorId === member.userId}
                  onChange={() => onChange({ action: "transfer", successorId: member.userId })}
                  data-testid={`deletion-successor-${group.groupId}-${member.userId}`}
                />
                <span className="min-w-0 break-words text-sm font-semibold">{member.name || "（名前なし）"}</span>
                {!member.holdsKey && (
                  <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900">
                    鍵待ち
                  </span>
                )}
              </label>
            </li>
          ))}
        </ul>
      )}
      <label className={radioRow}>
        <input
          type="radio"
          name={`deletion-action-${group.groupId}`}
          className={radioInput}
          checked={choice?.action === "delete"}
          onChange={() => onChange({ action: "delete" })}
          data-testid={`deletion-delete-${group.groupId}`}
        />
        <span className="text-sm leading-snug">グループを消す</span>
      </label>
      {choice?.action === "delete" && (
        <p className="ml-8 text-sm leading-relaxed text-gray-700">
          {group.isEncrypted ? DELETION_MESSAGES.deleteEncrypted : DELETION_MESSAGES.deletePlain}
        </p>
      )}
      {isInvalid && (
        <p id={errorId} className="mt-2 text-sm font-semibold text-red-600">
          {problem === "gone" ? DELETION_MESSAGES.successorGone : DELETION_MESSAGES.choiceMissing}
        </p>
      )}
    </fieldset>
  )
}
