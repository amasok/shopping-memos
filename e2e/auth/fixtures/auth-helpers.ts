import { expect, type Page } from "@playwright/test"
import { E2E_ORIGIN } from "../../ports"
import { ageOtpEvents, e2eHeaders, getUser, waitForFirstSync, waitForKeyOpened } from "./db-helpers"
import { autoUnlock, prepareKeys, waitForEncryption } from "./e2ee-helpers"

/** E2Eテスト用のユーザーメールアドレス */
export const USER_A_EMAIL = "user-a@e2e-test.local"
export const USER_B_EMAIL = "user-b@e2e-test.local"
/**
 * 大量のデータ（上限ちょうどの 1000 件など）を入れるテスト専用のユーザー（#170）。
 * 共有のユーザー A に入れると、その後に流れる画面のテスト（ホームの一覧の表示待ち）が遅くなって落ちるため、分ける
 */
export const USER_BULK_EMAIL = "user-bulk@e2e-test.local"

/** storageState ファイルパス */
export const USER_A_STORAGE = "e2e/.auth/user-a.json"
export const USER_B_STORAGE = "e2e/.auth/user-b.json"
export const USER_BULK_STORAGE = "e2e/.auth/user-bulk.json"

/** Cloudflare の Turnstile のテスト用のトークン（E2E はテスト用の secret なので、空でなければ通る） */
const TURNSTILE_DUMMY_TOKEN = "XXXX.DUMMY.TOKEN.XXXX"
/** サーバーの再送の間隔（同じアドレスへの送信は 60 秒に 1 回。E2E でも制限は外さない） */
const RESEND_INTERVAL_MS = 60_000

let ipSeq = 0
/**
 * ログインのたびに別の IP（x-real-ip）を使い、IP ごとの上限（送信 3 通/分・20 通/日）に当たらないようにする
 * （ローカルと CI は Vercel ではないので、ヘッダがそのまま届く。design の D8）
 */
function nextTestIp(): string {
  ipSeq += 1
  const run = process.pid % 250
  return `10.${run}.${Math.floor(ipSeq / 250) % 250}.${(ipSeq % 250) + 1}`
}

type OtpState = { otp: string | null; sentAt: string | null; now: string }

async function readOtp(page: Page, email: string, origin: string): Promise<OtpState> {
  const res = await page.request.get(`${origin}/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: e2eHeaders(),
  })
  if (!res.ok()) throw new Error(`テスト用のルートに失敗しました: ${res.status()}`)
  return res.json()
}

/**
 * 同じアドレスにもう一度送れるように、再送の間隔を過ぎたことにする。サーバーの送信の記録を古くする（制限は外さない）。
 * 記録に届かない環境（.env だけで起動したサーバーなど）では、残りの時間を待つ
 */
export async function passResendInterval(page: Page, email: string, origin = E2E_ORIGIN): Promise<void> {
  const { sentAt, now } = await readOtp(page, email, origin)
  if (!sentAt) return
  const elapsed = new Date(now).getTime() - new Date(sentAt).getTime()
  if (elapsed >= RESEND_INTERVAL_MS || (await ageOtpEvents(email, RESEND_INTERVAL_MS))) return
  // eslint-disable-next-line no-restricted-syntax -- サーバーの時計で数える間隔で、記録を古くできなければ待つしかない（CI と test:e2e:local は通らない）
  await page.waitForTimeout(RESEND_INTERVAL_MS - elapsed + 1000)
}

/**
 * メールのコードでログインする（#61 A3a 5.2）。セッションの Cookie がブラウザのコンテキストに入る
 *
 * 1. コードを送る（POST /api/auth/email-otp/send-verification-otp）
 * 2. テスト用のルート（GET /api/test/otp）から、送ったコードを読む（TestMailboxEmailSender が持つ）
 * 3. コードでログインする（POST /api/auth/sign-in/email-otp）
 * 同じアドレスに 60 秒以内に送ると、サーバーは黙って送らない（再送の間隔）。そのときは間隔を過ぎたことにしてから送る（passResendInterval）。
 * merge 済みの印は付けないので、次に画面を開くと DataMergeContext がゲストのデータを merge する。
 * 暗号化の鍵（#299）は準備を済ませ、画面の解除も自動で進める（鍵の画面を確かめるテストは showKeySetup: true）。
 * ログインしたユーザーの ID を返す
 */
export async function loginWithOtp(
  page: Page,
  email: string,
  options: { displayName?: string | null; origin?: string; showKeySetup?: boolean } = {}
): Promise<string> {
  // offline のプロジェクト（別のポートの本番ビルド）では、そのサーバーでログインする（コードはサーバーごとのメモリに入る）
  const origin = options.origin ?? E2E_ORIGIN
  const ip = nextTestIp()
  const headers = { "content-type": "application/json", origin, "x-real-ip": ip }

  const before = await readOtp(page, email, origin)
  await passResendInterval(page, email, origin)

  const send = await page.request.post(`${origin}/api/auth/email-otp/send-verification-otp`, {
    headers: { ...headers, "x-turnstile-token": TURNSTILE_DUMMY_TOKEN },
    data: { email, type: "sign-in" },
  })
  if (!send.ok()) throw new Error(`コードの送信に失敗しました: ${send.status()} ${await send.text()}`)

  let otp: string | null = null
  await expect
    .poll(
      async () => {
        const after = await readOtp(page, email, origin)
        otp = after.sentAt && after.sentAt !== before.sentAt ? after.otp : null
        return otp
      },
      { timeout: 10_000, message: "新しいコードが届かない" }
    )
    .not.toBeNull()

  const signIn = await page.request.post(`${origin}/api/auth/sign-in/email-otp`, {
    headers,
    data: { email, otp },
  })
  if (!signIn.ok()) throw new Error(`コードでのログインに失敗しました: ${signIn.status()} ${await signIn.text()}`)

  // 表示名を入れる（#61 A4）。入れないと、表示名が空のユーザーは画面を開くたびに /onboarding へ誘導される。
  // tRPC の mutation なので、オリジンの確認（#61 A3a の D6）を通るよう Origin を付ける。null なら入れない（表示名の設定の E2E）
  const displayName = options.displayName === undefined ? `E2E ${email.split("@")[0].slice(0, 40)}` : options.displayName
  if (displayName !== null) {
    const res = await page.request.post(`${origin}/api/trpc/identity.updateProfile`, {
      headers: { "content-type": "application/json", origin },
      data: { json: { name: displayName } },
    })
    if (!res.ok()) throw new Error(`表示名の保存に失敗しました: ${res.status()} ${await res.text()}`)
  }

  const { user } = (await signIn.json()) as { user: { id: string } }
  if (!options.showKeySetup) {
    await prepareKeys(page.request, user.id, origin)
    await autoUnlock(page.context())
  }
  return user.id
}

export async function loginAndSaveState(
  page: Page,
  email: string,
  storagePath: string
): Promise<string> {
  await loginWithOtp(page, email)

  // 3. ホームに遷移する
  await page.goto("/")
  // 以前の仕組みからの移行（ゲストのデータの扱いのバージョン）が済むのを待つ。
  // 済む前に印を付けて保存すると、各テストの最初の読み込みで、印が以前の意味の印として扱われる
  await page.waitForFunction(() => localStorage.getItem("guest-data-version") === "2")

  // 4. ユーザーIDを取得（seed APIを使用）
  const { id: userId } = await getUser(email)

  // 5. 画面がセッションを確かめて、merge 済みの印を付けるのを待つ（送るデータがないので、読み込み直しはない）。
  // この印を保存しておくと、各テストで merge をやり直さない
  await page.waitForFunction((uid) => localStorage.getItem(`data-merge-completed-${uid}`) === "true", userId)

  // 6. 個人のデータの暗号化が済むのを待つ（#299）。途中で保存すると、テストの間に暗号化が始まって結果が揺れる
  await waitForEncryption(page.request)

  // 7. storageState を保存
  await page.context().storageState({ path: storagePath })

  return userId
}

/**
 * ログインの後に画面を開き、ゲストのデータの merge が終わって、画面が落ち着くまで待つ（#229）。
 *
 * 送るデータがあると、merge は「merge 済み」の印（localStorage の data-merge-completed-）を付けてから、
 * 後片付け（ゲストの DB を空にする）をして画面を読み込み直す（DataMergeContext の executeMerge）。
 * 印だけを見て進むと、読み込み直しの途中で page.evaluate が「Execution context was destroyed」で落ちる。
 * そのため、送るデータがあるとき（reloads: true）は、読み込み直した後の画面（navigation の type が reload）で
 * 印が見えるまで待つ。送るデータがないときは読み込み直さないので、印だけを待つ。
 * その後、鍵が開き、最初の同期と個人のデータの暗号化が済むのを待つ
 */
export async function openHomeAndWaitForMerge(
  page: Page,
  userId: string,
  { reloads }: { reloads: boolean }
): Promise<void> {
  await page.goto("/")
  await expect
    .poll(
      () =>
        page
          .evaluate((expectReload) => {
            const merged = Object.keys(localStorage).some((k) => k.startsWith("data-merge-completed-"))
            const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined
            return merged && (!expectReload || navigation?.type === "reload")
          }, reloads)
          // 読み込み直しの間の evaluate の失敗は「まだ」として待ち続ける
          .catch(() => false),
      { timeout: 30_000, message: reloads ? "merge の後の読み込み直しが終わらない" : "merge が終わらない" }
    )
    .toBe(true)
  await waitForKeyOpened(page, userId)
  await waitForFirstSync(page, userId)
  await waitForEncryption(page.request)
}
