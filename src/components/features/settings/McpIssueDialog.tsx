"use client"

import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { Copy } from "lucide-react"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { ErrorText, KeyDialog, StepActions, StepHeading } from "@/components/features/e2ee/KeyDialog"
import { UnlockPanel } from "@/components/features/e2ee/UnlockPanel"
import type { E2eeApi, KeySet } from "@/components/features/e2ee/useE2eeApi"
import { serverErrorCode } from "@/lib/trpcError"
import type { OpenedKeys } from "@/modules/e2ee/application/client/keyOperations"
import { prepareMcpToken, type PreparedMcpToken } from "@/modules/mcp/application/client/issueToken"
import {
  DEFAULT_MCP_TOKEN_DAYS,
  MCP_SCOPES,
  MCP_TOKEN_DAYS,
  MCP_TOKEN_NAME_MAX,
  type McpScope,
  type McpTokenDays,
} from "@/shared/schemas/mcpTokens"
import { MCP_MESSAGES, MCP_SCOPE_LABELS, MCP_WARNINGS, issueRefusalMessage } from "./mcpMessages"
import type { McpTokensApi } from "./useMcpTokens"

type Step = "explain" | "form" | "unlock" | "sending" | "retry" | "refused" | "done"

/**
 * 外部のエージェントのトークンの発行（#304）。説明 → 名前・できること・期限 → 鍵を開き直す → トークンを 1 回だけ見せる。
 * トークンと、送る内容（authKey が入る）は、この画面のメモリにだけ置き、閉じたら捨てる
 */
export function McpIssueDialog({
  userId,
  keySet,
  e2eeApi,
  api,
  onClose,
}: {
  userId: string
  keySet: KeySet
  e2eeApi: E2eeApi
  api: McpTokensApi
  onClose: () => void
}) {
  const [step, setStep] = useState<Step>("explain")
  const [name, setName] = useState("")
  const [canWrite, setCanWrite] = useState(true)
  // 消した商品は元に戻せないので、選んだ人だけに許す
  const [canDelete, setCanDelete] = useState(false)
  // ほかのメンバーが書いた商品も渡るので、選んだ人だけに許す（#428）
  const [canUseGroups, setCanUseGroups] = useState(false)
  const [days, setDays] = useState<McpTokenDays>(DEFAULT_MCP_TOKEN_DAYS)
  const [error, setError] = useState<string | null>(null)
  /** 発行できたときだけ入れる、見せる値 */
  const [token, setToken] = useState<string | null>(null)
  /** 送る内容。送れたか分からないときは、同じ内容で確かめて送り直す */
  const prepared = useRef<PreparedMcpToken | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      prepared.current = null
    }
  }, [])

  function refuse(message: string) {
    prepared.current = null
    setError(message)
    setStep("refused")
  }

  async function send() {
    const current = prepared.current
    if (!current) return
    setStep("sending")
    setError(null)
    const chosen = { read: true, write: canWrite, delete: canDelete, groups: canUseGroups }
    const scopes = MCP_SCOPES.filter((scope) => chosen[scope])
    try {
      await api.issue({ ...current.input, name, days, scopes })
    } catch (cause) {
      const refusal = issueRefusalMessage(serverErrorCode(cause))
      // 応答だけが届かなかったか、前に送った分がもう届いているかもしれない。上限で断られたときも、数えられたのは自分の分かもしれない
      const isIssued = await api.has(current.input.id).catch(() => null)
      if (!mounted.current) return
      if (isIssued !== true) {
        if (refusal !== null && isIssued === false) refuse(refusal)
        else {
          setError(MCP_MESSAGES.uncertain)
          setStep("retry")
        }
        return
      }
    }
    if (!mounted.current) return
    prepared.current = null
    setToken(current.token)
    setStep("done")
  }

  async function issue({ accountKey }: OpenedKeys) {
    try {
      const next = await prepareMcpToken(userId, keySet, accountKey)
      if (!mounted.current) return
      prepared.current = next
    } catch {
      // エラーの中身は出さない（鍵の値が混ざらないように）
      if (mounted.current) refuse(MCP_MESSAGES.prepareFailed)
      return
    } finally {
      accountKey.fill(0)
    }
    await send()
  }

  // 発行の後は、うっかり閉じてトークンを失わないよう、右上と Esc では閉じない
  const canClose = step !== "sending" && step !== "done"

  return (
    <KeyDialog
      title="外部のエージェントとつなぐ"
      testId="mcp-issue"
      onClose={canClose ? onClose : undefined}
      closeLabel={step === "refused" ? "閉じる" : "やめる"}
    >
      <div className="flex flex-1 flex-col" key={step}>
        {step === "explain" && <Explanation onNext={() => setStep("form")} />}
        {step === "form" && (
          <TokenForm
            name={name}
            canWrite={canWrite}
            canDelete={canDelete}
            canUseGroups={canUseGroups}
            days={days}
            onName={setName}
            onCanWrite={setCanWrite}
            onCanDelete={setCanDelete}
            onCanUseGroups={setCanUseGroups}
            onDays={setDays}
            onBack={() => setStep("explain")}
            onSubmit={() => setStep("unlock")}
          />
        )}
        {step === "unlock" && (
          <UnlockPanel
            userId={userId}
            keySet={keySet}
            api={e2eeApi}
            heading="暗号化の鍵を開き直します"
            description="エージェントに預ける鍵を、トークンで包むためです。開くと、トークンを発行します。"
            onOpened={issue}
          />
        )}
        {step === "sending" && (
          <p role="status" className="my-auto text-center text-base text-gray-700">
            トークンを発行しています
          </p>
        )}
        {(step === "retry" || step === "refused") && (
          <>
            <StepHeading>
              {step === "retry" ? "発行できたか確かめられませんでした" : "トークンを発行できませんでした"}
            </StepHeading>
            {error && <ErrorText>{error}</ErrorText>}
            <StepActions>
              {step === "retry" ? (
                <Button size="lg" className="w-full" onClick={() => void send()} data-testid="mcp-issue-retry">
                  もう一度送る
                </Button>
              ) : (
                <Button size="lg" className="w-full" onClick={onClose}>
                  設定に戻る
                </Button>
              )}
            </StepActions>
          </>
        )}
        {step === "done" && token !== null && (
          <IssuedToken
            token={token}
            onDone={() => {
              setToken(null)
              onClose()
            }}
          />
        )}
      </div>
    </KeyDialog>
  )
}

function Explanation({ onNext }: { onNext: () => void }) {
  return (
    <>
      <StepHeading>つなぐ前に、弱くなる点を確かめてください</StepHeading>
      <p className="mt-2 text-sm leading-relaxed text-gray-700">
        {MCP_MESSAGES.about}つなぐための合言葉（トークン）を発行し、エージェントに登録します。
      </p>
      <ul className="mt-4 space-y-4" data-testid="mcp-warnings">
        {MCP_WARNINGS.map(({ title, text }) => (
          <li key={title} className="border-l-4 border-amber-500 pl-3">
            <h3 className="text-base font-bold leading-snug text-gray-900">{title}</h3>
            <p className="mt-1 text-sm leading-relaxed text-gray-700">{text}</p>
          </li>
        ))}
      </ul>
      <StepActions>
        <Button size="lg" className="w-full" onClick={onNext} data-testid="mcp-issue-next">
          わかりました。次へ
        </Button>
      </StepActions>
    </>
  )
}

function TokenForm({
  name,
  canWrite,
  canDelete,
  canUseGroups,
  days,
  onName,
  onCanWrite,
  onCanDelete,
  onCanUseGroups,
  onDays,
  onBack,
  onSubmit,
}: {
  name: string
  canWrite: boolean
  canDelete: boolean
  canUseGroups: boolean
  days: McpTokenDays
  onName: (name: string) => void
  onCanWrite: (canWrite: boolean) => void
  onCanDelete: (canDelete: boolean) => void
  onCanUseGroups: (canUseGroups: boolean) => void
  onDays: (days: McpTokenDays) => void
  onBack: () => void
  onSubmit: () => void
}) {
  function submit(event: FormEvent) {
    event.preventDefault()
    if (name.trim() !== "") onSubmit()
  }
  return (
    <form onSubmit={submit} className="flex flex-1 flex-col" noValidate>
      <StepHeading>トークンの名前・できること・期限を決めます</StepHeading>
      <div className="mt-4">
        <Input
          id="mcp-token-name"
          label="名前"
          placeholder="例: Muse"
          value={name}
          maxLength={MCP_TOKEN_NAME_MAX}
          onChange={(event) => onName(event.target.value)}
          autoComplete="off"
          aria-describedby="mcp-token-name-hint"
          data-testid="mcp-token-name"
        />
        <p id="mcp-token-name-hint" className="mt-2 text-sm text-gray-600">
          どのエージェントのものか、後で見分けるための名前です
        </p>
      </div>
      <fieldset className="mt-5">
        <legend className="text-base font-semibold text-gray-900">できること</legend>
        <p className="mt-1 text-sm leading-relaxed text-gray-700">
          「{MCP_SCOPE_LABELS.read}」はいつも付きます。個人の商品を一覧にして見せます。後から変えるときは、トークンを発行し直します。
        </p>
        <ScopeCheckbox
          scope="write"
          hint="商品の追加と変更、買い物リストの作成を許します"
          checked={canWrite}
          onChange={onCanWrite}
        />
        <ScopeCheckbox
          scope="delete"
          hint="商品を消すことを許します。消した商品は元に戻せません"
          checked={canDelete}
          onChange={onCanDelete}
        />
        <ScopeCheckbox
          scope="groups"
          hint="メンバー全員が許可したグループの全部で、上で選んだことを許します。後から使えるようになったグループも含みます。ほかのメンバーが書いた商品も渡ります。商品を消せるのは、オーナーが削除も許したグループだけです"
          checked={canUseGroups}
          onChange={onCanUseGroups}
        />
      </fieldset>
      <fieldset className="mt-5">
        <legend className="text-base font-semibold text-gray-900">期限</legend>
        <div className="mt-1">
          {MCP_TOKEN_DAYS.map((option) => (
            <label key={option} className="flex min-h-11 cursor-pointer items-center gap-3 py-1.5 text-gray-900">
              <input
                type="radio"
                name="mcp-token-days"
                className="h-5 w-5 shrink-0 accent-[var(--theme-primary)]"
                checked={days === option}
                onChange={() => onDays(option)}
                data-testid={`mcp-token-days-${option}`}
              />
              <span className="text-base">{option} 日</span>
            </label>
          ))}
        </div>
      </fieldset>
      <StepActions>
        <Button
          type="submit"
          size="lg"
          className="w-full"
          disabled={name.trim() === ""}
          data-testid="mcp-issue-to-unlock"
        >
          次へ
        </Button>
        <Button type="button" variant="ghost" size="lg" className="w-full" onClick={onBack}>
          説明に戻る
        </Button>
      </StepActions>
    </form>
  )
}

function ScopeCheckbox({
  scope,
  hint,
  checked,
  onChange,
}: {
  scope: Exclude<McpScope, "read">
  hint: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  const id = `mcp-scope-${scope}`
  return (
    <>
      <label className="mt-1 flex min-h-11 cursor-pointer items-center gap-3 py-1.5 text-gray-900">
        <input
          type="checkbox"
          className="h-5 w-5 shrink-0 accent-[var(--theme-primary)]"
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
          aria-describedby={`${id}-hint`}
          data-testid={id}
        />
        <span className="text-base">{MCP_SCOPE_LABELS[scope]}</span>
      </label>
      <p id={`${id}-hint`} className="text-sm leading-relaxed text-gray-600">
        {hint}
      </p>
    </>
  )
}

function IssuedToken({ token, onDone }: { token: string; onDone: () => void }) {
  const [status, setStatus] = useState<string | null>(null)
  const endpoint = `${window.location.origin}/api/mcp`

  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setStatus(`${label}をコピーしました`)
    } catch {
      setStatus(`${label}をコピーできませんでした。長押しで選んでコピーしてください`)
    }
  }

  return (
    <div className="flex flex-1 flex-col" data-testid="mcp-issued">
      <StepHeading>トークンを発行しました</StepHeading>
      <p className="mt-2 text-sm font-bold leading-relaxed text-red-700">
        トークンが出るのは、この 1 回だけです。画面を閉じると、もう表示できません。
      </p>
      <CopyField label="接続先の URL" value={endpoint} testId="mcp-endpoint" onCopy={copy} />
      <CopyField label="トークン" value={token} testId="mcp-token" onCopy={copy} />
      <p role="status" className="mt-2 min-h-5 text-sm text-gray-700" data-testid="mcp-copy-status">
        {status}
      </p>
      <p className="mt-2 text-sm leading-relaxed text-gray-700">
        エージェントの設定の、秘密の値を入れる欄に入れてください。チャットには貼らないでください。ヘッダで指定するときは、
        <code className="break-words font-mono">Authorization: Bearer</code> の後に、空白を 1 つ空けて入れます。
      </p>
      <StepActions>
        <Button size="lg" className="w-full" onClick={onDone} data-testid="mcp-issue-done">
          登録したので閉じる
        </Button>
      </StepActions>
    </div>
  )
}

function CopyField({
  label,
  value,
  testId,
  onCopy,
}: {
  label: string
  value: string
  testId: string
  onCopy: (label: string, value: string) => Promise<void>
}) {
  const labelId = useId()
  return (
    <section aria-labelledby={labelId} className="mt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 id={labelId} className="text-base font-semibold text-gray-900">
          {label}
        </h3>
        <Button
          variant="secondary"
          size="sm"
          className="min-h-11 shrink-0"
          aria-label={`${label}をコピー`}
          onClick={() => void onCopy(label, value)}
          data-testid={`${testId}-copy`}
        >
          <Copy className="mr-2 h-4 w-4" />
          コピー
        </Button>
      </div>
      {/* 翻訳の機能が、値を外のサービスに送らないようにする */}
      <p
        translate="no"
        className="selectable notranslate mt-1 break-all rounded-lg bg-gray-100 p-3 font-mono text-sm leading-relaxed text-gray-900"
        data-testid={testId}
      >
        {value}
      </p>
    </section>
  )
}
