import { formatJstMonthDayTime } from "@/lib/format"
import { UNREADABLE_TEXT } from "@/modules/e2ee/domain/encryptedColumns"
import type { NotificationKind } from "@/modules/notifications/domain/notificationKinds"

/** お知らせの文と、押した先（#376。design-ui.md の承認済みの文） */

/**
 * 文の部分。人が付けた名前は name に分け、画面が 1 つずつ <bdi> で囲む。
 * 文字の向きを変える書式の文字が入っていても、隣の文の並びを崩さないため
 */
export type NoticePart = string | { name: string }

interface NoticeMessage {
  text: string
  /** グループの名前を引けたときの文。group は「」付きの名前 */
  named?: (group: readonly NoticePart[]) => NoticePart[]
  /** 件数があるときの文 */
  counted?: (count: number) => string
  /** グループの商品への、だれかのエージェントの操作（#428） */
  agentWork?: {
    sentence: (groupName: string | null, agent: readonly NoticePart[], count: number | null) => NoticePart[]
    unit: string
  }
  /** 2 行目。今のメールの案内と中身をそろえる */
  detail?: string
  /** 押した先。group は、そのグループの画面 */
  opens: "group" | "/groups" | "/settings" | null
}

const CHECK_PASSKEYS = "心当たりがなければ、すべての端末からログアウトし、身に覚えのないパスキーを削除してください。"
const RECREATE_RECOVERY = "心当たりがなければ、すべての端末からログアウトし、復旧キーを作り直してください。"

const REVOKE_WRITE_TOKEN =
  "心当たりがなければ、設定の「外部のエージェント」で、「追加と変更」を許したトークンを取り消してください。"

const ANY_AGENT = "外部のエージェント"

const quoted = (groupName: string): NoticePart[] => ["「", { name: groupName }, "」"]

function agentWorkMessage(verb: string, unit: string): NoticeMessage {
  return {
    text: `グループの商品を、${ANY_AGENT}が${verb}`,
    agentWork: {
      sentence: (groupName, agent, count) => [
        ...(groupName ? quoted(groupName) : ["グループ"]),
        "の商品を、",
        ...agent,
        `が${count ? ` ${count} ${unit}` : ""}${verb}`,
      ],
      unit,
    },
    // トークンのないメンバーにも届くので、個人の分の「トークンを取り消してください」とは変える
    detail:
      "止めたいときは、オーナーがグループの画面でオフにできます。自分のエージェントなら、設定でトークンを取り消せます。",
    opens: "group",
  }
}

const NOTICE_MESSAGES: Record<NotificationKind, NoticeMessage> = {
  join_requested: {
    text: "グループに、参加の申し込みが届いています",
    named: (group) => [...group, "に、参加の申し込みが届いています"],
    opens: "group",
  },
  rekey_requested: {
    text: "グループで、鍵の渡し直しを頼まれています",
    named: (group) => [...group, "で、鍵の渡し直しを頼まれています"],
    opens: "group",
  },
  invite_received: { text: "グループへの招待が届いています", opens: "/groups" },
  join_approved: {
    text: "グループへの参加が承認されました",
    named: (group) => [...group, "への参加が承認されました"],
    opens: "group",
  },
  join_declined: { text: "グループへの参加は承認されませんでした", opens: null },
  group_ownership_received: {
    text: "前のオーナーが退会したため、グループのオーナーになりました",
    named: (group) => ["前のオーナーが退会したため、", ...group, "のオーナーになりました"],
    opens: "group",
  },
  group_removed: {
    text: "グループから外されました",
    named: (group) => [...group, "から外されました"],
    opens: null,
  },
  group_deleted: {
    text: "入っていたグループが削除されました",
    named: (group) => [...group, "は削除されました"],
    opens: null,
  },
  group_key_loss: {
    text: "グループのデータを読めなくなるおそれがあります",
    named: (group) => [...group, "のデータを読めなくなるおそれがあります"],
    detail:
      "鍵を持つ最後のメンバーが退会を申し込みました。グループの画面を開き、商品の名前が読めなければ「鍵を渡してもらう」を押して、承認してもらってください。",
    opens: "group",
  },
  group_agents_requested: {
    text: "グループで外部のエージェントを使う許可を求められています",
    named: (group) => [...group, "で外部のエージェントを使う許可を求められています"],
    opens: "group",
  },
  group_agents_enabled: {
    text: "グループの商品を、外部のエージェントから使えるようになりました",
    named: (group) => [...group, "の商品を、外部のエージェントから使えるようになりました"],
    opens: "group",
  },
  group_agents_delete_enabled: {
    text: "グループの商品を、外部のエージェントから消せるようになりました",
    named: (group) => [...group, "の商品を、外部のエージェントから消せるようになりました"],
    opens: "group",
  },
  group_agents_disabled: {
    text: "グループの商品は、外部のエージェントから使えなくなりました",
    named: (group) => [...group, "の商品は、外部のエージェントから使えなくなりました"],
    opens: "group",
  },
  passkey_added: { text: "パスキーが追加されました", detail: CHECK_PASSKEYS, opens: "/settings" },
  passkey_removed: { text: "パスキーが削除されました", detail: CHECK_PASSKEYS, opens: "/settings" },
  key_passkey_added: {
    text: "暗号化の鍵を開けるパスキーが追加されました",
    detail:
      "心当たりがなければ、すべての端末からログアウトし、身に覚えのないパスキーを削除して、復旧キーを作り直してください。",
    opens: "/settings",
  },
  key_passkey_removed: {
    text: "暗号化の鍵を開けるパスキーが外されました",
    detail: RECREATE_RECOVERY,
    opens: "/settings",
  },
  recovery_replaced: { text: "復旧キーが作り直されました", detail: RECREATE_RECOVERY, opens: "/settings" },
  reset_requested: {
    text: "暗号化の鍵の作り直しが申し込まれました",
    detail: "心当たりがなければ、鍵を開ける端末で取り消してください。",
    opens: "/settings",
  },
  reset_cancelled: {
    text: "暗号化の鍵の作り直しが取り消されました",
    detail: RECREATE_RECOVERY,
    opens: "/settings",
  },
  reset_executed: {
    text: "暗号化の鍵が作り直されました",
    detail: "続けて使うには、新しい鍵を準備してください。",
    opens: "/settings",
  },
  deletion_requested: {
    text: "退会が申し込まれました",
    detail: "心当たりがなければ、すぐに取り消し、すべての端末からログアウトしてください。",
    opens: "/settings",
  },
  deletion_cancelled: {
    text: "退会の申し込みが取り消されました",
    detail: "心当たりがなければ、すべての端末からログアウトしてください。",
    opens: "/settings",
  },
  deletion_postponed: {
    text: "退会の日が延びました",
    detail: "グループの鍵を持つのがあなただけです。ほかのメンバーに鍵を渡してください。",
    opens: "/settings",
  },
  email_changed: {
    text: "ログイン用のメールアドレスが変わりました",
    detail: "心当たりがなければ、すべての端末からログアウトし、メールアドレスを変え直してください。",
    opens: "/settings",
  },
  mcp_token_created: {
    text: "外部のエージェントのトークンが発行されました",
    detail:
      "心当たりがなければ、そのトークンを取り消し、すべての端末からログアウトして、復旧キーを作り直してください。",
    opens: "/settings",
  },
  mcp_token_revoked: {
    text: "外部のエージェントのトークンが取り消されました",
    detail: "心当たりがなければ、すべての端末からログアウトしてください。",
    opens: "/settings",
  },
  mcp_items_added: {
    text: "外部のエージェントが商品を追加しました",
    counted: (count) => `外部のエージェントが商品を ${count} 件追加しました`,
    detail: REVOKE_WRITE_TOKEN,
    opens: "/settings",
  },
  mcp_items_updated: {
    text: "外部のエージェントが商品を変更しました",
    // 同じ商品を 2 度変えても 2 と数えるので、「件」にしない
    counted: (count) => `外部のエージェントが商品を ${count} 回変更しました`,
    detail: REVOKE_WRITE_TOKEN,
    opens: "/settings",
  },
  mcp_list_created: {
    text: "外部のエージェントが買い物リストを作りました",
    counted: (count) => `外部のエージェントが買い物リストを ${count} 件作りました`,
    detail: REVOKE_WRITE_TOKEN,
    opens: "/settings",
  },
  mcp_items_deleted: {
    text: "外部のエージェントが商品を消しました",
    counted: (count) => `外部のエージェントが商品を ${count} 件消しました`,
    detail: "心当たりがなければ、設定の「外部のエージェント」で、「削除」を許したトークンを取り消してください。",
    opens: "/settings",
  },
  group_agent_items_added: agentWorkMessage("追加しました", "件"),
  group_agent_items_updated: agentWorkMessage("変更しました", "回"),
  group_agent_items_deleted: agentWorkMessage("消しました", "件"),
}

/** この版の画面が文を持つ種類か。新しいサーバーが足した種類は、前の版の画面では出せない */
export function hasNoticeMessage(kind: string): kind is NotificationKind {
  return Object.hasOwn(NOTICE_MESSAGES, kind)
}

/** 端末が持つグループの名前。ない・解けないなら null */
export function findGroupName(groups: readonly { id: string; name: string }[], groupId: string | null): string | null {
  const name = groups.find(({ id }) => id === groupId)?.name
  return name && name !== UNREADABLE_TEXT ? name : null
}

/** グループの商品を操作したエージェント（useNoticeActors） */
export interface NoticeActor {
  /** 「花子さんのエージェント」など */
  label: readonly NoticePart[]
  itemCount: number
  /** 消した商品の名前。新しい順で、読めないものと、上限を超えた古いものは入らない */
  deletedNames: readonly string[]
}

interface NoticeFacts {
  groupName: string | null
  itemCount: number | null
  /** だれの操作かを決められなければ null */
  actors?: readonly NoticeActor[] | null
}

/** 全部が 1 人の分なら、その人。前の版が足した分があると、だれのものか分からないので、1 人の分とはしない */
function soleActor({ itemCount, actors }: NoticeFacts): NoticeActor | null {
  return actors?.length === 1 && actors[0].itemCount === itemCount ? actors[0] : null
}

/** 「卵、牛乳 ほか 1 件」。読める名前がなければ空 */
function deletedParts({ itemCount, deletedNames }: NoticeActor): NoticePart[] {
  if (deletedNames.length === 0) return []
  const rest = itemCount - deletedNames.length
  const names = deletedNames.flatMap((name, i): NoticePart[] => (i > 0 ? ["、", { name }] : [{ name }]))
  return rest > 0 ? [...names, ` ほか ${rest} 件`] : names
}

/** グループの名前や件数が分かれば入れた文、なければ入れない文 */
export function noticeText(kind: NotificationKind, facts: NoticeFacts): NoticePart[] {
  const { text, named, counted, agentWork } = NOTICE_MESSAGES[kind]
  const { groupName, itemCount } = facts
  if (agentWork) return agentWork.sentence(groupName, soleActor(facts)?.label ?? [ANY_AGENT], itemCount)
  if (named && groupName) return named(quoted(groupName))
  if (counted && itemCount) return [counted(itemCount)]
  return [text]
}

/** 文の下に並べる内訳。1 人の分なら消した商品の名前だけ、2 人以上なら人ごとの件数と名前 */
export function noticeBreakdown(kind: NotificationKind, facts: NoticeFacts): NoticePart[][] {
  const { agentWork } = NOTICE_MESSAGES[kind]
  if (!agentWork || !facts.actors) return []
  const sole = soleActor(facts)
  if (sole) return [deletedParts(sole)].filter((names) => names.length > 0)
  return facts.actors.map((actor) => {
    const names = deletedParts(actor)
    const count = `が ${actor.itemCount} ${agentWork.unit}`
    return [...actor.label, count, ...(names.length > 0 ? ["（", ...names, "）"] : [])]
  })
}

export function noticeDetail(kind: NotificationKind): string | null {
  return NOTICE_MESSAGES[kind].detail ?? null
}

/** 押した先。開くものがなければ null */
export function noticeHref(kind: NotificationKind, groupId: string | null): string | null {
  const { opens } = NOTICE_MESSAGES[kind]
  if (opens !== "group") return opens
  return groupId ? `/groups/${encodeURIComponent(groupId)}` : null
}

/** 日本時間の日時（例: 1月7日 9:05） */
export const formatNoticeDate = formatJstMonthDayTime

export const NOTICE_LIST_MESSAGES = {
  done: "対応は終わっています",
  empty: "お知らせはありません",
  emptyDetail: "90 日より前のものは消えます",
  offline: "オフラインでは、お知らせを読めません",
  signedOut: "お知らせを見るには、ログインしてください",
  failed: "お知らせを読めませんでした",
} as const
