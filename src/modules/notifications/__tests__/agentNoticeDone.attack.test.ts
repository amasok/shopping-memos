// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { NotificationListService } from "../application/services/NotificationListService"

/** 許可の求めの「済み」の判断（#428 の 1.4。「許可の求めが届き、許可すると済みになる」） */
const AT = new Date("2026-12-26T00:00:00Z")

const notice = (kind: string, groupId: string) => ({ kind, groupId, readAt: null })

function listWith(unanswered: string[], notices: ReturnType<typeof notice>[]) {
  const unansweredAgentGroupIds = vi.fn(async () => new Set(unanswered))
  const service = new NotificationListService({
    repository: { listLatest: async () => notices, listUnread: async () => notices },
    pending: {
      requests: async () => [],
      hasInvite: async () => false,
      keyLossGroupIds: async () => new Set<string>(),
      unansweredAgentGroupIds,
    },
  } as never)
  return { unansweredAgentGroupIds, list: () => service.list("B", 50, AT) }
}

describe("許可の求めの済み", () => {
  it("まだ許可していないグループの分だけを残し、許可した（かオフになった）分は件数からも外す", async () => {
    const { list, unansweredAgentGroupIds } = listWith(
      ["waiting"],
      [notice("group_agents_requested", "waiting"), notice("group_agents_requested", "answered")]
    )
    const { notices, unreadCount } = await list()
    expect(notices.map(({ groupId, isDone }) => [groupId, isDone])).toEqual([
      ["waiting", false],
      ["answered", true],
    ])
    expect(unreadCount).toBe(1)
    expect(unansweredAgentGroupIds).toHaveBeenCalledWith("B", ["waiting", "answered"])
  })

  it("使えるようになった・使えなくなった・削除の許しのお知らせは、済みにしない", async () => {
    const kinds = ["group_agents_enabled", "group_agents_disabled", "group_agents_delete_enabled"]
    const { list } = listWith([], kinds.map((kind) => notice(kind, "g")))
    const { notices, unreadCount } = await list()
    expect(notices.map(({ isDone }) => isDone)).toEqual([false, false, false])
    expect(unreadCount).toBe(3)
  })
})
