import type { ReactElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render } from "@testing-library/react"

/** サーバーが断ったときのエラーの形（tRPC） */
export const serverError = (message: string, code = "CONFLICT") => Object.assign(new Error(message), { data: { code } })

/** 再試行しない QueryClient で描く */
export function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrap = (node: ReactElement) => <QueryClientProvider client={client}>{node}</QueryClientProvider>
  const view = render(wrap(ui))
  return { ...view, client, rerender: (node: ReactElement) => view.rerender(wrap(node)) }
}
