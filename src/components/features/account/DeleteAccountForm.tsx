"use client"

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react"
import { useQuery } from "@tanstack/react-query"
import { ErrorText, LossWarning } from "@/components/features/e2ee/KeyDialog"
import { E2EE_MESSAGES } from "@/components/features/e2ee/messages"
import { serverErrorCode } from "@/components/features/e2ee/useE2eeApi"
import { OnlineOnlyHint } from "@/components/features/sync/OnlineOnlyHint"
import { Button, Checkbox, Input, LoadingPage } from "@/components/ui"
import { accountDeletionKey, useAccountDeletion } from "@/contexts/AccountDeletionContext"
import { useSync } from "@/contexts/SyncContext"
import { useOpenedGroups } from "@/hooks/data/useOpenedGroups"
import { useOnlineOnly } from "@/hooks/useOnlineOnly"
import { trpc } from "@/infrastructure/trpc/client"
import { SESSION_NOT_FRESH } from "@/lib/auth/passkey"
import { UNREADABLE_TEXT } from "@/modules/e2ee/domain/encryptedColumns"
import { executeAfterFrom } from "@/modules/identity/domain/services/accountDeletionPolicy"
import { ACCOUNT_DELETION_ERRORS, type GroupChoice as ConfirmedChoice } from "@/shared/schemas/accountDeletion"
import { choiceProblem, GroupChoice, type DeletionGroup, type DraftChoice } from "./GroupChoice"
import { DELETION_CONFIRMATION, DELETION_MESSAGES, deletionSummary, keyLossWarning, requestErrorMessage } from "./messages"

const REAUTH_URL = `/login?${new URLSearchParams({ reauth: "1", callbackUrl: "/settings/delete-account" }).toString()}`
const HINT_ID = "delete-account-online-only-hint"

/** 選んだ内容の誤り（直すところに移る） */
const CONTENT_ERRORS: readonly string[] = Object.values(ACCOUNT_DELETION_ERRORS)

/** 申し込みの前の同期を待つ上限。残った変更は、7 日の間に送れる */
export const PRE_SYNC_TIMEOUT_MS = 10_000

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-xl bg-card p-4 shadow-sm">
      <h2 className="text-base font-bold text-gray-900">{title}</h2>
      {children}
    </section>
  )
}

/**
 * 退会の申し込み（#360）。申し込みの後（ほかの端末で申し込んだときも）は、消えるもの・残るものと日付だけを出す。
 * 取り消しは上の知らせ（AccountDeletionBanner）で行う。利用者が替わったら作り直すよう、key に userId を渡して使う
 */
export function DeleteAccountForm({ userId }: { userId: string }) {
  const { client } = trpc.useUtils()
  const deletion = useAccountDeletion()
  const { pendingCount, sync } = useSync()
  const onlineOnly = useOnlineOnly()
  const preview = useQuery({
    queryKey: accountDeletionKey(userId, "preview"),
    // 名前は端末のキャッシュ（useGroups）から取らない。鍵を開いていない端末では、同期が始まらず空のままになる
    queryFn: async () => {
      const [{ groups }, named] = await Promise.all([
        client.accountDeletion.preview.query(),
        client.identity.getGroups.query(),
      ])
      return { groups, names: named.map(({ id, name }) => ({ id, name })) }
    },
    // メンバーと鍵は、ほかの人の操作で変わる。名前の入った答えは、画面を離れたら残さない
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: true,
  })
  const openedNames = useOpenedGroups(preview.data?.names)

  const [estimate] = useState(() => executeAfterFrom(new Date()))
  const [choices, setChoices] = useState<Record<string, DraftChoice>>({})
  const [confirmedIds, setConfirmedIds] = useState<readonly string[]>([])
  const [value, setValue] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reauth, setReauth] = useState(false)
  /** 一度申し込もうとしたか（足りないところを示す） */
  const [attempted, setAttempted] = useState(false)

  const form = useRef<HTMLFormElement>(null)
  const summary = useRef<HTMLParagraphElement>(null)
  const submitting = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // 足りないところに移す。断られて読み直したときは、新しい一覧が描かれてから移す
  const shouldFocusInvalid = useRef(false)
  useEffect(() => {
    if (!shouldFocusInvalid.current) return
    const target = form.current?.querySelector<HTMLElement>("[data-invalid] input")
    if (!target) return
    shouldFocusInvalid.current = false
    target.focus()
  })

  const executeAfter = deletion?.status?.executeAfter ?? null

  if (preview.isLoading || deletion?.isLoading) return <LoadingPage />
  if (!preview.data) {
    return (
      <div className="rounded-xl bg-card p-4 shadow-sm">
        <ErrorText>{E2EE_MESSAGES.network}</ErrorText>
        <Button variant="secondary" className="mt-3 w-full" onClick={() => void preview.refetch()}>
          もう一度試す
        </Button>
      </div>
    )
  }

  const groups: DeletionGroup[] = preview.data.groups
  const nameOf = (groupId: string) => openedNames?.find(({ id }) => id === groupId)?.name || UNREADABLE_TEXT
  const aloneGroups = groups.filter(({ members }) => members.length === 0)
  const ownedGroups = groups.filter(({ role, members }) => role === "owner" && members.length > 0)
  /** 残すと、残る人が読めなくなりうるグループ。オーナーのグループは、引き継ぐと選んでから確かめる */
  const keyLossGroups = groups.filter(
    ({ groupId, role, isLastKeyHolder }) =>
      isLastKeyHolder && (role !== "owner" || choices[groupId]?.action === "transfer")
  )
  const canSubmit = !busy && !onlineOnly.disabled && value.trim() === DELETION_CONFIRMATION

  /** 足りないところを示して、そこに移る */
  function refuse(message: string | null) {
    setAttempted(true)
    setError(message)
    shouldFocusInvalid.current = true
  }

  async function submit() {
    if (submitting.current || !canSubmit || !deletion) return
    setReauth(false)
    const problems = ownedGroups.map((group) => choiceProblem(group, choices[group.groupId]))
    if (problems.includes("gone")) return refuse(DELETION_MESSAGES.successorGone)
    if (problems.includes("missing")) return refuse(DELETION_MESSAGES.choiceMissing)
    if (keyLossGroups.some(({ groupId }) => !confirmedIds.includes(groupId))) return refuse(null)

    const input = {
      choices: ownedGroups.map(({ groupId }) => ({ groupId, ...choices[groupId] }) as ConfirmedChoice),
      confirmedKeyLossGroupIds: keyLossGroups.map(({ groupId }) => groupId),
    }
    submitting.current = true
    setBusy(true)
    setError(null)
    try {
      if (pendingCount > 0) {
        await Promise.race([sync().catch(() => {}), new Promise((resolve) => setTimeout(resolve, PRE_SYNC_TIMEOUT_MS))])
        // 同期を待つ間に、画面を離れたか、利用者が替わった
        if (!mounted.current) return
      }
      await deletion.request(input)
      window.scrollTo({ top: 0 })
      summary.current?.focus({ preventScroll: true })
    } catch (cause) {
      const code = serverErrorCode(cause)
      if (code === SESSION_NOT_FRESH) setReauth(true)
      else if (code !== null && CONTENT_ERRORS.includes(code)) refuse(requestErrorMessage(cause))
      else setError(requestErrorMessage(cause))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      <p
        ref={summary}
        tabIndex={-1}
        className="text-sm leading-relaxed text-gray-800 focus:outline-none"
        data-testid="deletion-summary"
      >
        {deletionSummary(executeAfter ?? estimate)}
      </p>
      <Section title="消えるもの">
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-gray-700" data-testid="deletion-removed">
          <li>個人のリスト・商品・タグ・購入の履歴</li>
          <li>暗号化の鍵とパスキーの登録</li>
          {aloneGroups.length > 0 && (
            <li className="break-words">自分 1 人のグループ（{aloneGroups.map(({ groupId }) => nameOf(groupId)).join("、")}）</li>
          )}
        </ul>
      </Section>
      <Section title="残るもの">
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-gray-700">
          <li>グループに足した商品・タグ・リスト（グループのオーナーのものになります）</li>
          <li>不正ログインの調査のためのログインの記録（最長 90 日）</li>
        </ul>
      </Section>
      {!executeAfter && (
        <form
          ref={form}
          className="space-y-4"
          noValidate
          data-testid="deletion-form"
          onSubmit={(event: FormEvent) => {
            event.preventDefault()
            void submit()
          }}
        >
          {ownedGroups.length > 0 && (
            <Section title="オーナーのグループをどうしますか">
              <div className="mt-3 space-y-4">
                {ownedGroups.map((group) => (
                  <GroupChoice
                    key={group.groupId}
                    group={group}
                    name={nameOf(group.groupId)}
                    choice={choices[group.groupId]}
                    onChange={(choice) => {
                      setChoices((current) => ({ ...current, [group.groupId]: choice }))
                      setError(null)
                    }}
                    showMissing={attempted}
                    disabled={busy}
                  />
                ))}
              </div>
            </Section>
          )}
          {keyLossGroups.map(({ groupId }) => {
            const isConfirmed = confirmedIds.includes(groupId)
            const isInvalid = attempted && !isConfirmed
            const warningId = `deletion-key-loss-${groupId}`
            return (
              <div key={groupId} data-invalid={isInvalid || undefined} data-testid={warningId}>
                <div id={warningId} className="break-words">
                  <LossWarning>{keyLossWarning(nameOf(groupId))}</LossWarning>
                </div>
                <Checkbox
                  className={`mt-2 rounded-lg p-2 ${isInvalid ? "outline-2 outline-red-500" : ""}`}
                  label="読めなくなることを分かったうえで申し込む"
                  checked={isConfirmed}
                  disabled={busy}
                  aria-describedby={warningId}
                  aria-invalid={isInvalid || undefined}
                  onChange={() =>
                    setConfirmedIds((ids) => (isConfirmed ? ids.filter((id) => id !== groupId) : [...ids, groupId]))
                  }
                  data-testid={`deletion-key-loss-confirm-${groupId}`}
                />
              </div>
            )
          })}
          <div className="rounded-xl bg-card p-4 shadow-sm">
            <Input
              id="deletion-confirmation"
              label={`確認のため「${DELETION_CONFIRMATION}」と入力してください`}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              disabled={busy}
              autoComplete="off"
              data-testid="deletion-confirmation"
            />
            {error && <ErrorText>{error}</ErrorText>}
            {reauth && (
              <div role="alert" className="mt-3 rounded-lg bg-amber-50 p-3" data-testid="deletion-reauth">
                <p className="text-sm leading-relaxed text-gray-800">{DELETION_MESSAGES.reauth}</p>
                <Button
                  type="button"
                  size="sm"
                  className="mt-2"
                  // ログイン画面は読み込み直して開く（ほかのログインの導線と同じ）
                  // eslint-disable-next-line @next/next/no-location-assign-relative-destination
                  onClick={() => window.location.assign(REAUTH_URL)}
                >
                  ログインし直す
                </Button>
              </div>
            )}
            <OnlineOnlyHint id={HINT_ID} hint={onlineOnly.hint} className="mt-3" />
            <Button
              type="submit"
              variant="danger"
              size="lg"
              className="mt-4 w-full"
              disabled={!canSubmit}
              aria-describedby={onlineOnly.disabled ? HINT_ID : undefined}
              data-testid="deletion-submit"
            >
              退会を申し込む
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}
