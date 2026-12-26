import { describe, expect, it } from "vitest"
import { UNREADABLE_TEXT } from "@/modules/e2ee/domain/encryptedColumns"
import { NOTIFICATION_KINDS, type NotificationKind } from "@/modules/notifications/domain/notificationKinds"
import { findGroupName, formatNoticeDate, hasNoticeMessage, noticeDetail, noticeHref, noticeText } from "../messages"

const GROUP_ID = "11111111-1111-4111-8111-111111111111"

/** design-ui.md の表。種類・名前を引けたときの文・引けないときの文・押した先 */
const TABLE: [NotificationKind, string, string, string | null][] = [
  ["join_requested", "「見本の家族」に、参加の申し込みが届いています", "グループに、参加の申し込みが届いています", `/groups/${GROUP_ID}`],
  ["rekey_requested", "「見本の家族」で、鍵の渡し直しを頼まれています", "グループで、鍵の渡し直しを頼まれています", `/groups/${GROUP_ID}`],
  ["invite_received", "グループへの招待が届いています", "グループへの招待が届いています", "/groups"],
  ["join_approved", "「見本の家族」への参加が承認されました", "グループへの参加が承認されました", `/groups/${GROUP_ID}`],
  ["join_declined", "グループへの参加は承認されませんでした", "グループへの参加は承認されませんでした", null],
  [
    "group_ownership_received",
    "前のオーナーが退会したため、「見本の家族」のオーナーになりました",
    "前のオーナーが退会したため、グループのオーナーになりました",
    `/groups/${GROUP_ID}`,
  ],
  ["group_removed", "「見本の家族」から外されました", "グループから外されました", null],
  ["group_deleted", "「見本の家族」は削除されました", "入っていたグループが削除されました", null],
  [
    "group_key_loss",
    "「見本の家族」のデータを読めなくなるおそれがあります",
    "グループのデータを読めなくなるおそれがあります",
    `/groups/${GROUP_ID}`,
  ],
  [
    "group_agents_requested",
    "「見本の家族」で外部のエージェントを使う許可を求められています",
    "グループで外部のエージェントを使う許可を求められています",
    `/groups/${GROUP_ID}`,
  ],
  [
    "group_agents_enabled",
    "「見本の家族」の商品を、外部のエージェントから使えるようになりました",
    "グループの商品を、外部のエージェントから使えるようになりました",
    `/groups/${GROUP_ID}`,
  ],
  [
    "group_agents_delete_enabled",
    "「見本の家族」の商品を、外部のエージェントから消せるようになりました",
    "グループの商品を、外部のエージェントから消せるようになりました",
    `/groups/${GROUP_ID}`,
  ],
  [
    "group_agents_disabled",
    "「見本の家族」の商品は、外部のエージェントから使えなくなりました",
    "グループの商品は、外部のエージェントから使えなくなりました",
    `/groups/${GROUP_ID}`,
  ],
  ["passkey_added", "パスキーが追加されました", "パスキーが追加されました", "/settings"],
  ["passkey_removed", "パスキーが削除されました", "パスキーが削除されました", "/settings"],
  ["key_passkey_added", "暗号化の鍵を開けるパスキーが追加されました", "暗号化の鍵を開けるパスキーが追加されました", "/settings"],
  ["key_passkey_removed", "暗号化の鍵を開けるパスキーが外されました", "暗号化の鍵を開けるパスキーが外されました", "/settings"],
  ["recovery_replaced", "復旧キーが作り直されました", "復旧キーが作り直されました", "/settings"],
  ["reset_requested", "暗号化の鍵の作り直しが申し込まれました", "暗号化の鍵の作り直しが申し込まれました", "/settings"],
  ["reset_cancelled", "暗号化の鍵の作り直しが取り消されました", "暗号化の鍵の作り直しが取り消されました", "/settings"],
  ["reset_executed", "暗号化の鍵が作り直されました", "暗号化の鍵が作り直されました", "/settings"],
  ["deletion_requested", "退会が申し込まれました", "退会が申し込まれました", "/settings"],
  ["deletion_cancelled", "退会の申し込みが取り消されました", "退会の申し込みが取り消されました", "/settings"],
  ["deletion_postponed", "退会の日が延びました", "退会の日が延びました", "/settings"],
  ["mcp_token_created", "外部のエージェントのトークンが発行されました", "外部のエージェントのトークンが発行されました", "/settings"],
  ["mcp_token_revoked", "外部のエージェントのトークンが取り消されました", "外部のエージェントのトークンが取り消されました", "/settings"],
  ["mcp_items_added", "外部のエージェントが商品を追加しました", "外部のエージェントが商品を追加しました", "/settings"],
  ["mcp_items_updated", "外部のエージェントが商品を変更しました", "外部のエージェントが商品を変更しました", "/settings"],
  ["mcp_list_created", "外部のエージェントが買い物リストを作りました", "外部のエージェントが買い物リストを作りました", "/settings"],
  ["mcp_items_deleted", "外部のエージェントが商品を消しました", "外部のエージェントが商品を消しました", "/settings"],
]

describe("お知らせの文（#376）", () => {
  it("種類の全部に文がある", () => {
    expect(TABLE.map(([kind]) => kind).sort()).toEqual([...NOTIFICATION_KINDS].sort())
    for (const kind of NOTIFICATION_KINDS) expect(hasNoticeMessage(kind), kind).toBe(true)
  })

  it.each(TABLE)("%s の文と押した先", (kind, named, unnamed, href) => {
    expect(noticeText(kind, { groupName: "見本の家族", itemCount: null })).toBe(named)
    expect(noticeText(kind, { groupName: null, itemCount: null })).toBe(unnamed)
    expect(noticeHref(kind, GROUP_ID)).toBe(href)
  })

  it.each<[NotificationKind, string]>([
    ["mcp_items_added", "外部のエージェントが商品を 12 件追加しました"],
    ["mcp_items_updated", "外部のエージェントが商品を 12 回変更しました"],
    ["mcp_list_created", "外部のエージェントが買い物リストを 12 件作りました"],
    ["mcp_items_deleted", "外部のエージェントが商品を 12 件消しました"],
  ])("%s は、件数があれば数を入れる", (kind, text) => {
    expect(noticeText(kind, { groupName: null, itemCount: 12 })).toBe(text)
  })

  it("追加・変更・リスト作成は「追加と変更」の、削除は「削除」の許可のあるトークンの取り消しを案内する", () => {
    for (const kind of ["mcp_items_added", "mcp_items_updated", "mcp_list_created"] as const) {
      expect(noticeDetail(kind)).toBe(
        "心当たりがなければ、設定の「外部のエージェント」で、「追加と変更」を許したトークンを取り消してください。"
      )
    }
    expect(noticeDetail("mcp_items_deleted")).toContain("「削除」を許したトークン")
  })

  it("グループの ID がなければ、グループの画面を開かせない", () => {
    expect(noticeHref("join_approved", null)).toBeNull()
  })

  it("開く先のグループの ID は、パスの区切りや別のサイトの URL として働かない", () => {
    expect(noticeHref("join_approved", "../../evil?x=1#y")).toBe("/groups/..%2F..%2Fevil%3Fx%3D1%23y")
  })

  it("オブジェクトの組み込みの名前や知らない種類を、文のある種類と間違えない", () => {
    for (const kind of ["toString", "__proto__", "constructor", "new_kind", ""]) {
      expect(hasNoticeMessage(kind), kind).toBe(false)
    }
  })

  // Scenario: 種類ごとに今のメールと同じ対処を案内する
  it("パスキーの追加は身に覚えのないパスキーの削除を、退会の申し込みは取り消しを案内する", () => {
    expect(noticeDetail("passkey_added")).toBe(
      "心当たりがなければ、すべての端末からログアウトし、身に覚えのないパスキーを削除してください。"
    )
    expect(noticeDetail("deletion_requested")).toBe(
      "心当たりがなければ、すぐに取り消し、すべての端末からログアウトしてください。"
    )
  })

  it("2 行目は、設定を開く種類（安全とエージェントの操作）と、読めなくなるおそれにだけある", () => {
    const withDetail = NOTIFICATION_KINDS.filter((kind) => noticeDetail(kind) !== null)
    const opensSettings = NOTIFICATION_KINDS.filter((kind) => noticeHref(kind, null) === "/settings")
    expect(opensSettings).toHaveLength(17)
    expect(withDetail.sort()).toEqual([...opensSettings, "group_key_loss"].sort())
  })
})

describe("グループの名前", () => {
  const groups = [
    { id: "g1", name: "見本の家族" },
    { id: "g2", name: UNREADABLE_TEXT },
    { id: "g3", name: "" },
  ]
  it.each([
    ["端末にある", "g1", "見本の家族"],
    ["端末にない", "g9", null],
    ["解けない", "g2", null],
    ["空", "g3", null],
    ["ID がない", null, null],
  ])("%s", (_label, id, expected) => {
    expect(findGroupName(groups, id)).toBe(expected)
  })
})

it("日時は日本時間で出す", () => {
  expect(formatNoticeDate(new Date("2026-12-24T15:05:00Z"))).toBe("12月25日 0:05")
})
