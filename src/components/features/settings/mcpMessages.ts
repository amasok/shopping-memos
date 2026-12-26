import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { MAX_MCP_TOKENS, MCP_TOKEN_ERRORS, type McpScope } from "@/shared/schemas/mcpTokens"

/** 外部のエージェントの画面の文言（#304） */

/** 発行の前に知らせること（弱くなる点）。specs の「発行の前に弱くなる点を知らせる」 */
export const MCP_WARNINGS = [
  {
    title: "エージェントの会社に、商品の中身が渡ります",
    text: "エージェントが見た商品の名前・数量・タグ・メモは、エージェントを動かす会社に渡ります。その先でどう使われるかは、買い物メモでは止められません。",
  },
  {
    title: "呼び出しの間だけ、サーバーが鍵を開きます",
    text: "ふだんサーバーは個人のデータを読めません。つなぐと、エージェントが呼び出すたびに、その間だけサーバーが暗号化の鍵を開き、個人のデータを読める状態になります。",
  },
  {
    title: "許すと、エージェントが商品とリストを書きます",
    text: "「追加と変更」を許すと、エージェントは確かめずに個人の商品を追加・変更し、買い物リストを作ることがあります。読み違えたり、商品の名前やメモに書かれた文に従ったりして、頼んでいない変更をすることもあります。",
  },
  {
    title: "許すと、エージェントが商品を消します",
    text: "「削除」を許すと、エージェントは確かめずに個人の商品を消すことがあります。頼んでいない商品を消すこともあり、消した商品は元に戻せません。",
  },
  {
    title: "グループの商品は渡しませんが、鍵の仕組みでは開けます",
    text: "グループの商品は、アプリが断るのでエージェントには渡りません。ただし、預ける鍵の仕組みでは、グループのデータも、ほかのメンバーが書いたものも含めて開けてしまいます。止めているのはアプリの決まりで、暗号ではありません。",
  },
  {
    title: "トークンをチャットに貼らないでください",
    text: "トークンは、エージェントの設定の、秘密の値を入れる欄に入れてください。トークンを知った人はだれでも、期限が切れるか取り消すまで、個人の商品を見られます。許していれば、追加と変更、削除もできます。",
  },
  {
    title: "ログアウトしても止まりません",
    text: "ログアウトしても、パスキーを消しても、トークンは使えるままです。止めるときは、この設定で取り消してください。",
  },
] as const

export const MCP_SCOPE_LABELS: Record<McpScope, string> = {
  read: "見る",
  write: "追加と変更",
  delete: "削除",
}

export const MCP_MESSAGES = {
  about: "Muse などの AI のエージェントから、個人の商品を見たり、許せば追加・変更・削除したりできるようにします。",
  off: "今は新しくつなげません。残っているトークンの取り消しはできます。",
  migrateFirst: "つなぐには、先に個人のデータの暗号化を済ませてください（この画面の「暗号化」）。",
  limit: `使えるトークンは ${MAX_MCP_TOKENS} つまでです。使わないものを取り消すと、新しく発行できます。`,
  listFailed:
    "外部のエージェントの状態を読み込めませんでした。つないだエージェントの確認と取り消しは、読み込めるとできます。通信の状態を確かめて、もう一度お試しください",
  preparing: "発行できるかを確かめています",
  keySetFailed: "暗号化の状態を読み込めないので、発行できません。通信の状態を確かめて、画面を開き直してください",
  retireFailed:
    "この端末に残った前のデータを片づけられないので、発行できません。端末の空き容量を確かめて、もう一度お試しください",
  protectionNote:
    "外部のエージェントをつなぐと、エージェントが呼び出している間は例外で、サーバーが鍵を開き、中身を読める状態になります。",
  revoked: "トークンを取り消しました",
  revokeFailed: "取り消せたか確かめられませんでした。通信の状態を確かめて、もう一度お試しください",
  prepareFailed: "トークンを作れませんでした。画面を閉じて、もう一度お試しください",
  uncertain:
    "発行できたか確かめられませんでした。通信の状態を確かめて、もう一度送ってください。やめたときは、一覧に残ったトークンがないか確かめ、あれば取り消してください",
} as const

/** 発行を断られた理由の文。ここにない符号と、答えのないときは null（発行できたか分からない） */
export function issueRefusalMessage(code: string | null): string | null {
  switch (code) {
    case MCP_TOKEN_ERRORS.off:
      return "今は新しくつなげません"
    case MCP_TOKEN_ERRORS.limit:
      return MCP_MESSAGES.limit
    case E2EE_ERRORS.migrationIncomplete:
    case E2EE_ERRORS.noKeys:
      return MCP_MESSAGES.migrateFirst
    case E2EE_ERRORS.keyOutdated:
    case E2EE_ERRORS.authKeyInvalid:
      return "暗号化の鍵が、ほかの端末で変わりました。画面を閉じて、もう一度お試しください"
    case "TOO_MANY_REQUESTS":
      return "発行の回数が多すぎます。時間をおいて、もう一度お試しください"
    default:
      return null
  }
}
