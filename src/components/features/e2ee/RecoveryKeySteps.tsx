"use client"

import { useState, type FormEvent } from "react"
import { Copy, Download } from "lucide-react"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { matchesRecoveryKeyEnd } from "@/modules/e2ee/domain/crypto"
import { ErrorText, LossWarning, StepActions, StepHeading } from "./KeyDialog"
import { E2EE_MESSAGES } from "./messages"

const FILE_NAME = "買い物メモの復旧キー.txt"

/** 復旧キーをテキストのファイルとして端末に保存する（サーバーは通らない） */
function saveAsFile(recoveryKey: string) {
  const text = `買い物メモの復旧キー\n\n${recoveryKey}\n\nほかの人に見せないでください。${E2EE_MESSAGES.loss}。\n`
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }))
  const link = document.createElement("a")
  link.href = url
  link.download = FILE_NAME
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** 復旧キーを見せて、控えてもらう */
export function RecoveryKeyDisplay({ recoveryKey, onNext }: { recoveryKey: string; onNext: () => void }) {
  const [status, setStatus] = useState<string | null>(null)

  async function copy() {
    try {
      await navigator.clipboard.writeText(recoveryKey)
      setStatus("コピーしました。安全な場所に貼り付けて保存してください")
    } catch {
      setStatus("コピーできませんでした。書き写すか、ファイルに保存してください")
    }
  }

  return (
    <>
      <StepHeading>復旧キーを控えてください</StepHeading>
      <p className="mt-2 text-sm leading-relaxed text-gray-700">
        パスキーが使えなくなったときに、暗号化の鍵を開くためのキーです。この画面を閉じると、もう表示できません。
      </p>
      <p
        className="selectable mt-4 rounded-lg bg-gray-100 p-4 text-center font-mono text-xl font-bold leading-loose tracking-wide text-gray-900"
        data-testid="recovery-key"
      >
        {recoveryKey}
      </p>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Button variant="secondary" size="md" onClick={() => void copy()} data-testid="recovery-key-copy">
          <Copy className="mr-2 h-4 w-4" />
          コピー
        </Button>
        <Button
          variant="secondary"
          size="md"
          onClick={() => {
            saveAsFile(recoveryKey)
            setStatus("ファイルに書き出しました。保存できたか、ファイルを開いて確かめてください")
          }}
          data-testid="recovery-key-save"
        >
          <Download className="mr-2 h-4 w-4" />
          保存
        </Button>
      </div>
      <p role="status" className="mt-2 min-h-5 text-sm text-gray-700">
        {status}
      </p>
      <LossWarning>{E2EE_MESSAGES.loss}</LossWarning>
      <p className="mt-3 text-sm leading-relaxed text-gray-700">
        紙に書くか、パスワードの管理アプリなどに保存し、ほかの人には見せないでください。
      </p>
      <StepActions>
        <Button size="lg" className="w-full" onClick={onNext} data-testid="recovery-key-next">
          控えました
        </Button>
      </StepActions>
    </>
  )
}

/** 控えたことの確かめ。最後の 4 文字が合うまで進めない */
export function RecoveryKeyConfirm({
  recoveryKey,
  onConfirmed,
  onBack,
}: {
  recoveryKey: string
  onConfirmed: () => void
  onBack: () => void
}) {
  const [value, setValue] = useState("")
  const [error, setError] = useState(false)

  function submit(event: FormEvent) {
    event.preventDefault()
    if (matchesRecoveryKeyEnd(value, recoveryKey)) onConfirmed()
    else setError(true)
  }

  return (
    <form onSubmit={submit} className="flex flex-1 flex-col" noValidate>
      <StepHeading>控えた復旧キーを確かめます</StepHeading>
      <p className="mb-4 mt-2 text-sm leading-relaxed text-gray-700">
        控えを見ながら、復旧キーの最後の 4 文字を入力してください。「-」は数えません。
      </p>
      {/* name は付けない（フォームの値として送られないように） */}
      <Input
        id="recovery-key-end"
        label="最後の 4 文字"
        value={value}
        onChange={(e) => {
          setValue(e.target.value)
          setError(false)
        }}
        autoComplete="off"
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        data-testid="recovery-key-end"
      />
      {error && <ErrorText>{E2EE_MESSAGES.confirmMismatch}</ErrorText>}
      <StepActions>
        <Button type="submit" size="lg" className="w-full" data-testid="recovery-key-confirm">
          確かめる
        </Button>
        <Button type="button" variant="ghost" size="lg" className="w-full" onClick={onBack} data-testid="recovery-key-back">
          復旧キーをもう一度見る
        </Button>
      </StepActions>
    </form>
  )
}
