import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import { policies } from "@/infrastructure/rate-limit/policies"
import { notifyUsersById } from "./notifyUserById"

/**
 * 鍵を持つ最後の人の退会で読めなくなりうることを、残るメンバーにメールで知らせる（#360 の design D5）。
 * 同じグループには 24 時間に 1 回、申し込む人ごとに 24 時間に 20 通まで。超えた分は、グループの画面の知らせだけになる。
 * 2 つのグループに入っている人にも 1 通だけ送る（中身が同じため）。失敗しても投げない
 */
export async function notifyGroupKeyLoss(
  requesterId: string,
  groups: readonly { groupId: string; memberIds: readonly string[] }[],
  executeAfter: Date
): Promise<void> {
  try {
    const recipients = await chooseRecipients(requesterId, groups)
    if (recipients.length === 0) return
    await notifyUsersById(recipients, "グループの鍵の知らせ", { kind: "group-key-loss", executeAfter })
  } catch (error) {
    console.error(`[auth] グループの鍵の知らせを送れませんでした: ${safeErrorSummary(error)}`)
  }
}

async function chooseRecipients(
  requesterId: string,
  groups: readonly { groupId: string; memberIds: readonly string[] }[]
): Promise<string[]> {
  const recipients = new Set<string>()
  for (const { groupId, memberIds } of groups) {
    if (!(await policies.groupKeyLossPerGroup.check(groupId)).ok) continue
    for (const memberId of memberIds) {
      if (recipients.has(memberId)) continue
      if (!(await policies.groupKeyLossPerRequester.check(requesterId)).ok) return [...recipients]
      recipients.add(memberId)
    }
  }
  return [...recipients]
}
