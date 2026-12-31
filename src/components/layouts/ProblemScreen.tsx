import type { CSSProperties, ReactNode } from "react"

/**
 * 画面を出せないときの、文と操作だけの画面（#46）。
 * スタイルのファイルを読めなくても使えるよう、見た目はすべてここに書く。テーマの色は、読めていれば使う
 */

const HOME_PATH = "/"

const screenStyle: CSSProperties = {
  boxSizing: "border-box",
  minHeight: "100dvh",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "12px",
  padding:
    "calc(24px + env(safe-area-inset-top)) 24px calc(24px + env(safe-area-inset-bottom))",
  textAlign: "center",
  color: "#1a1a1a",
  backgroundColor: "#ffffff",
}

const actionStyle: CSSProperties = {
  boxSizing: "border-box",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  width: "100%",
  minHeight: "48px",
  padding: "0 20px",
  border: "none",
  borderRadius: "12px",
  font: "inherit",
  fontWeight: 600,
  textDecoration: "none",
  cursor: "pointer",
}

const primaryStyle: CSSProperties = {
  ...actionStyle,
  color: "#ffffff",
  backgroundColor: "var(--theme-bar, #c2410c)",
}

const secondaryStyle: CSSProperties = {
  ...actionStyle,
  color: "#1a1a1a",
  backgroundColor: "#f3f4f6",
}

export interface ProblemScreenProps {
  title: string
  children: ReactNode
  /** 渡すと「もう一度開く」を出す */
  onReload?: () => void
  showHomeLink: boolean
}

export function ProblemScreen({ title, children, onReload, showHomeLink }: ProblemScreenProps) {
  return (
    <main style={screenStyle} data-testid="problem-screen">
      <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700 }}>{title}</h1>
      <p style={{ margin: 0, maxWidth: "320px", fontSize: "16px", lineHeight: 1.6, color: "#4b5563" }}>
        {children}
      </p>
      <div
        style={{ display: "flex", flexDirection: "column", gap: "12px", width: "100%", maxWidth: "320px", marginTop: "12px" }}
      >
        {onReload && (
          <button type="button" onClick={onReload} style={primaryStyle} data-testid="problem-reload">
            もう一度開く
          </button>
        )}
        {/* アプリの中の移動が壊れていても動くよう、Link ではなくページの読み込みで移る */}
        {showHomeLink && (
          // eslint-disable-next-line @next/next/no-html-link-for-pages
          <a href={HOME_PATH} style={onReload ? secondaryStyle : primaryStyle} data-testid="problem-home">
            ホームに戻る
          </a>
        )}
      </div>
    </main>
  )
}
