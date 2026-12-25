"use client"

import { useState } from "react"
import { Bot } from "lucide-react"
import { Button, ConfirmSheet } from "@/components/ui"
import { useE2eeApi, useKeySet, type KeySet } from "@/components/features/e2ee/useE2eeApi"
import { useRetiredData } from "@/components/features/e2ee/useResetCopy"
import { OnlineOnlyHint } from "@/components/features/sync/OnlineOnlyHint"
import { useAuth } from "@/contexts/AuthContext"
import { useOnlineOnly } from "@/hooks/useOnlineOnly"
import { formatJstDateTime } from "@/lib/format"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { MAX_MCP_TOKENS, MCP_SCOPES } from "@/shared/schemas/mcpTokens"
import { McpIssueDialog } from "./McpIssueDialog"
import { MCP_MESSAGES, MCP_SCOPE_LABELS } from "./mcpMessages"
import {
  hadNothingToShow,
  hasNothingToShow,
  useMcpTokens,
  useMcpTokensApi,
  type McpTokenItem,
  type McpTokenList,
} from "./useMcpTokens"

const ONLINE_HINT_ID = "mcp-online-only-hint"
const ISSUE_HINT_ID = "mcp-issue-hint"

const nameOf = (token: McpTokenItem) => token.name ?? "名前を読めないトークン"
const scopesOf = ({ scopes }: McpTokenItem) =>
  MCP_SCOPES.filter((scope) => scopes.includes(scope))
    .map((scope) => MCP_SCOPE_LABELS[scope])
    .join("・")

/**
 * 設定画面の「外部のエージェント」の欄（#304。ログイン中だけ）。
 * サーバーのスイッチが off なら発行は出さず、残っているトークンの一覧と取り消しだけを出す。それもなければ何も出さない。
 * 最初の読み込みに失敗したら、トークンを取り消したい人が気づけるよう、失敗とやり直しを出す。
 * スイッチの状態も同じ読み込みで得るので off かは分からないが、前に読めたときに出すものがなかった端末では出さない
 * （使っていない人に、通信が悪いたびに見せないため）。読めた後の読み直しの失敗では、前に読めた一覧を出し続ける
 */
export function McpTokenSection() {
  const { user, status } = useAuth()
  const userId = status === "authenticated" ? (user?.id ?? null) : null
  const { data, errorUpdateCount, isFetching, refetch } = useMcpTokens(userId)
  if (userId === null) return null
  // やり直しの間は isError が false に戻るので、失敗した回数で見る
  const isUnread = data === undefined
  if (isUnread ? errorUpdateCount === 0 || hadNothingToShow(userId) : hasNothingToShow(data)) return null
  return (
    <div className="rounded-xl bg-card p-4 shadow-sm" data-testid="mcp-section">
      <div className="flex items-center gap-2">
        <Bot className="h-5 w-5" style={{ color: "var(--theme-primary)" }} />
        <h2 className="font-semibold text-gray-900">外部のエージェント</h2>
      </div>
      {isUnread ? (
        <LoadFailed isRetrying={isFetching} onRetry={() => void refetch()} />
      ) : (
        <McpTokenContent key={userId} userId={userId} data={data} />
      )}
    </div>
  )
}

function LoadFailed({ isRetrying, onRetry }: { isRetrying: boolean; onRetry: () => void }) {
  const onlineOnly = useOnlineOnly()
  return (
    <>
      <OnlineOnlyHint id={ONLINE_HINT_ID} hint={onlineOnly.hint} className="mt-2" />
      <p role="alert" className="mt-3 text-sm leading-relaxed text-gray-700" data-testid="mcp-load-error">
        {MCP_MESSAGES.listFailed}
      </p>
      <Button
        size="sm"
        variant="secondary"
        className="mt-2 min-h-11"
        disabled={onlineOnly.disabled || isRetrying}
        aria-describedby={onlineOnly.disabled ? ONLINE_HINT_ID : undefined}
        onClick={onRetry}
        data-testid="mcp-load-retry"
      >
        {isRetrying ? "読み込んでいます" : "もう一度試す"}
      </Button>
    </>
  )
}

/** 「暗号化」の欄の「守られるもの」に足す例外。発行できない間は出さない */
export function McpProtectionNote() {
  const { user, status } = useAuth()
  const { data } = useMcpTokens(status === "authenticated" ? (user?.id ?? null) : null)
  if (!data?.serverOn) return null
  return (
    <p className="mt-2 text-sm leading-relaxed text-gray-700" data-testid="mcp-protection-note">
      {MCP_MESSAGES.protectionNote}
    </p>
  )
}

function McpTokenContent({ userId, data: { serverOn, tokens } }: { userId: string; data: McpTokenList }) {
  const api = useMcpTokensApi(userId)
  const onlineOnly = useOnlineOnly()
  const [revoking, setRevoking] = useState<McpTokenItem | "all" | null>(null)
  /** 閉じる動きの間も、シートの文を変えない */
  const [target, setTarget] = useState<McpTokenItem | "all" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const hintId = onlineOnly.disabled ? ONLINE_HINT_ID : undefined

  function askRevoke(next: McpTokenItem | "all") {
    setNotice(null)
    setError(null)
    setTarget(next)
    setRevoking(next)
  }

  async function revoke(): Promise<boolean> {
    if (revoking === null) return false
    setError(null)
    try {
      await (revoking === "all" ? api.revokeAll() : api.revoke(revoking.id))
    } catch {
      setError(MCP_MESSAGES.revokeFailed)
      return false
    }
    setRevoking(null)
    setNotice(MCP_MESSAGES.revoked)
    return true
  }

  return (
    <>
      <OnlineOnlyHint id={ONLINE_HINT_ID} hint={onlineOnly.hint} className="mt-2" />
      <p className="mt-3 text-sm leading-relaxed text-gray-600">{serverOn ? MCP_MESSAGES.about : MCP_MESSAGES.off}</p>

      {tokens.length > 0 && (
        <ul className="mt-3 divide-y divide-gray-100" data-testid="mcp-token-list">
          {tokens.map((token) => (
            <li key={token.id} className="flex items-start gap-3 py-3" data-testid="mcp-token-item">
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-medium text-gray-900">
                  {nameOf(token)}
                  {token.isExpired && (
                    <span className="ml-2 inline-block rounded-full bg-gray-200 px-2 py-0.5 text-xs font-semibold text-gray-700">
                      期限切れ
                    </span>
                  )}
                </p>
                <dl className="mt-1 space-y-0.5 text-xs leading-relaxed text-gray-600">
                  <Detail label="できること">{scopesOf(token)}</Detail>
                  <Detail label="作った日">{formatJstDateTime(token.createdAt)}</Detail>
                  <Detail label="最後に使った日時">
                    {token.lastUsedAt ? `${formatJstDateTime(token.lastUsedAt)} ごろ` : "まだ使われていません"}
                  </Detail>
                  <Detail label="期限">{formatJstDateTime(token.expiresAt)}</Detail>
                </dl>
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="min-h-11 shrink-0 text-red-600 hover:bg-red-50 hover:text-red-700"
                disabled={onlineOnly.disabled}
                aria-label={`${nameOf(token)}を取り消す`}
                aria-describedby={hintId}
                onClick={() => askRevoke(token)}
                data-testid="mcp-token-revoke"
              >
                取り消す
              </Button>
            </li>
          ))}
        </ul>
      )}

      {notice && (
        <p role="status" className="mt-3 text-sm text-gray-700" data-testid="mcp-notice">
          {notice}
        </p>
      )}

      {serverOn && (
        <IssueArea
          userId={userId}
          usableCount={tokens.filter((token) => !token.isExpired).length}
          api={api}
          offlineHintId={hintId}
          onOpen={() => setNotice(null)}
        />
      )}
      {tokens.length > 1 && (
        <Button
          variant="ghost"
          className="mt-2 w-full text-red-600 hover:bg-red-50 hover:text-red-700"
          disabled={onlineOnly.disabled}
          aria-describedby={hintId}
          onClick={() => askRevoke("all")}
          data-testid="mcp-token-revoke-all"
        >
          すべて取り消す
        </Button>
      )}

      <ConfirmSheet
        isOpen={revoking !== null}
        onClose={() => setRevoking(null)}
        title={target === "all" ? "トークンをすべて取り消す" : "トークンを取り消す"}
        error={{ message: error, testId: "mcp-revoke-error" }}
        actions={[
          { label: "取り消す", busyLabel: "取り消しています", onConfirm: revoke, testId: "mcp-revoke-confirm" },
        ]}
        testId="mcp-revoke-sheet"
      >
        <p className="break-words text-gray-700">
          {target === "all" || target === null
            ? `${tokens.length} つのトークンをすべて取り消しますか？`
            : `「${nameOf(target)}」を取り消しますか？`}
        </p>
        <p className="text-sm leading-relaxed text-gray-600">
          エージェントは、次の呼び出しから使えなくなります。すでに始まった呼び出しは、最後まで動くことがあります（長くて 60
          秒）。取り消したトークンは元に戻せません。
        </p>
      </ConfirmSheet>
    </>
  )
}

function Detail({ label, children }: { label: string; children: string }) {
  return (
    <div>
      <dt className="inline">{label}: </dt>
      <dd className="inline">{children}</dd>
    </div>
  )
}

/** 発行のボタンと画面。鍵の準備と移行の済んでいない人・上限まで使っている人には、先にすることを出す */
function IssueArea({
  userId,
  usableCount,
  api,
  offlineHintId,
  onOpen,
}: {
  userId: string
  usableCount: number
  api: ReturnType<typeof useMcpTokensApi>
  offlineHintId: string | undefined
  onOpen: () => void
}) {
  const e2eeApi = useE2eeApi(userId)
  const { data: keySet, isError } = useKeySet(userId)
  // 作り直しの後、端末に残った前のデータが片づくまで、新しい鍵を置かせない（「暗号化」の欄と同じ）
  const retired = useRetiredData(userId, keySet)
  /** 開いたときの鍵の組。途中で読み直しても替えない */
  const [issuingWith, setIssuingWith] = useState<KeySet | null>(null)

  /** 発行できない理由。オフラインの分は、欄の上に出ている */
  function blockedReason(): string | null {
    if (keySet === undefined) return isError ? MCP_MESSAGES.keySetFailed : MCP_MESSAGES.preparing
    if (!keySet?.ready || keySet.migratedAt === null) return MCP_MESSAGES.migrateFirst
    if (usableCount >= MAX_MCP_TOKENS) return MCP_MESSAGES.limit
    if (retired.status === "failed") return MCP_MESSAGES.retireFailed
    return retired.status === "pending" ? MCP_MESSAGES.preparing : null
  }
  const hint = blockedReason()
  const describedBy = [offlineHintId, hint !== null && ISSUE_HINT_ID].filter(Boolean).join(" ") || undefined

  return (
    <>
      {hint !== null && (
        <p id={ISSUE_HINT_ID} className="mt-3 text-sm leading-relaxed text-gray-700" data-testid="mcp-issue-hint">
          {hint}
        </p>
      )}
      {hint === MCP_MESSAGES.retireFailed && (
        <Button size="sm" variant="secondary" className="mt-2 min-h-11" onClick={retired.retry}>
          もう一度試す
        </Button>
      )}
      <Button
        variant="secondary"
        className="mt-3 w-full"
        disabled={hint !== null || offlineHintId !== undefined}
        aria-describedby={describedBy}
        onClick={() => {
          onOpen()
          setIssuingWith(keySet ?? null)
        }}
        data-testid="mcp-issue-open"
      >
        トークンを発行する
      </Button>
      {issuingWith && (
        <McpIssueDialog
          userId={userId}
          keySet={issuingWith}
          e2eeApi={e2eeApi}
          api={api}
          onClose={() => {
            keyVault.clearPendingPrfs()
            setIssuingWith(null)
          }}
        />
      )}
    </>
  )
}
