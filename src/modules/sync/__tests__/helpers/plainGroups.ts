/**
 * groupEncryptionState のモック: どのグループも平文（切り替えの前）とする。
 * グループの状態ごとの受け付け（#300）は実 DB のテストで確かめる
 */
export const plainGroups = {
  findListGroupIds: async () => [],
  lockGroupsForWrite: async () => ({
    values: () => [],
    get: (id: string) => ({
      id,
      currentKeyId: null,
      encryptionStartedAt: null,
      migratedAt: null,
      rotationNeededAt: null,
    }),
  }),
}
