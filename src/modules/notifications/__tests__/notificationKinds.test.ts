// @vitest-environment node
import { expect, it } from "vitest"
import { NOTIFICATION_KINDS, pushCategoryOf } from "../domain/notificationKinds"

// 区分を間違えると、違う文が届き、送る量の数え方も変わる（#376 の design-ui.md「プッシュの文」）
it("どの種類も、決まった区分で送る", () => {
  expect(Object.fromEntries(NOTIFICATION_KINDS.map((kind) => [kind, pushCategoryOf(kind)]))).toEqual({
    join_requested: "join_request",
    rekey_requested: "rekey_request",
    invite_received: "invite",
    join_approved: "group",
    join_declined: "group",
    group_ownership_received: "group",
    group_removed: "group",
    group_deleted: "group",
    group_key_loss: "group",
    group_agents_requested: "group",
    group_agents_enabled: "group",
    group_agents_delete_enabled: "group",
    group_agents_disabled: "group",
    passkey_added: "safety",
    passkey_removed: "safety",
    key_passkey_added: "safety",
    key_passkey_removed: "safety",
    recovery_replaced: "safety",
    reset_requested: "safety",
    reset_cancelled: "safety",
    reset_executed: "safety",
    deletion_requested: "safety",
    deletion_cancelled: "safety",
    deletion_postponed: "safety",
    email_changed: "safety",
    mcp_token_created: "safety",
    mcp_token_revoked: "safety",
    mcp_items_added: "agent",
    mcp_items_updated: "agent",
    mcp_list_created: "agent",
    mcp_items_deleted: "safety",
    group_agent_items_added: "agent",
    group_agent_items_updated: "agent",
    // ほかの人のエージェントの削除で、端末の本物の安全の通知を置き換えない
    group_agent_items_deleted: "agent",
  })
})
