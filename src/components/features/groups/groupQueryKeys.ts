/** グループの画面で、別の部品からも読み直す query のキー */

/** 参加と鍵の渡し直しの申し込み。外部のエージェントの設定を変えると、承認で止まるかも変わる（#428） */
export const joinRequestsKey = (userId: string, groupId: string) => ["groupInvites", "requests", userId, groupId]
