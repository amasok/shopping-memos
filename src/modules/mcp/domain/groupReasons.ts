/** グループを選んだ道具が断る理由の符号（#428 の design の D7）。操作の記録と、エージェントへの応答に残る */
export const GROUP_REASONS = {
  /** 許可がそろっていない・入っていない・ない。どれかは区別しない */
  unavailable: "group_unavailable",
  keyWaiting: "group_key_waiting",
  deleteOff: "group_delete_off",
  keyChanging: "group_key_changing",
} as const
