"use client"

import { SyncRefreshButton } from "./SyncRefreshButton"
import { SyncStatusBadge } from "./SyncStatusBadge"

/** ホームとリストの一覧のヘッダーの右（Header の rightAction）に置く、同期の状態と更新（#62 O9 の D7） */
export function SyncHeaderActions() {
  return (
    <div className="flex items-center" data-testid="sync-header-actions">
      <SyncStatusBadge />
      <SyncRefreshButton />
    </div>
  )
}
