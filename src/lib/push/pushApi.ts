import { createTRPCClient, httpLink } from "@trpc/client"
import superjson from "superjson"
import type { AppRouter } from "@/infrastructure/trpc/routers"

/** プッシュの登録の API（#376）。端末の後始末は React の外で動くので、フックを通さずに呼ぶ */
const client = createTRPCClient<AppRouter>({ links: [httpLink({ url: "/api/trpc", transformer: superjson })] })

export const pushApi = {
  config: () => client.notifications.pushConfig.query(),
  register: (input: { endpoint: string; p256dh: string; auth: string; expectedUserId: string }) =>
    client.notifications.registerPush.mutate(input),
  release: (endpoint: string) => client.notifications.releasePush.mutate({ endpoint }),
}
