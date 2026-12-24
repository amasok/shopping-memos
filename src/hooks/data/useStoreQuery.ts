"use client"

import { useSyncExternalStore } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import type { LocalStore } from "@/infrastructure/local/repository"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import type { CatalogSource } from "./useCatalogSource"

const openDataKey = () => keyVault.getSnapshot().open?.dataKey ?? null
const noDataKey = () => null

/** undefined は「読み込み中」だけに使う。行がないことは null で表す（#388） */
type Loaded = NonNullable<unknown> | null

/**
 * 端末の DB を見張って読む（store がなければ undefined = 読み込み中）。
 * 個人の行を読む鍵が閉じている間も undefined にし（解除の画面が出る）、鍵が開いたら読み直す（#299）。
 *
 * 条件（store・鍵・deps）が替わると、読み直すまでは前の答えを返す（一覧をちらつかせないため）。
 * ただし「行がない」（null）は、今の条件で読んだときだけ返す
 */
export function useStoreQuery<T extends Loaded>(
  store: LocalStore | null,
  query: (store: LocalStore) => Promise<T>,
  deps: readonly unknown[]
): T | undefined {
  const dataKey = useSyncExternalStore(keyVault.subscribe, openDataKey, noDataKey)
  const conditions = [store, dataKey, ...deps]
  const answer = useLiveQuery(async () => {
    if (!store) return undefined
    try {
      return { value: await query(store), conditions }
    } catch (error) {
      if (error instanceof KeyClosedError) return undefined
      throw error
    }
  }, conditions)

  const isStale = answer?.conditions.some((condition, index) => !Object.is(condition, conditions[index]))
  return answer?.value === null && isStale ? undefined : answer?.value
}

/** 端末の DB から読む画面を、読み込み中にするか。results は useStoreQuery の答え */
export function isStoreLoading(
  { awaitingFirstSync, isAuthLoading }: Pick<CatalogSource, "awaitingFirstSync" | "isAuthLoading">,
  ...results: unknown[]
): boolean {
  return results.includes(undefined) || awaitingFirstSync || isAuthLoading
}
