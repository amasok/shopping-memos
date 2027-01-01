import type { ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"

/** プライバシーの説明（#299 の 2.5） */
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))

import PrivacyPolicyPage from "../privacy/page"
import TermsOfServicePage from "../terms/page"

afterEach(() => vi.unstubAllEnvs())

describe("プライバシーの説明", () => {
  it("守るもの・守らないもの・なくしたとき・URL のプレビューが書いてあり、鍵の準備の後に暗号化するとわかる", () => {
    const { container } = render(<PrivacyPolicyPage />)
    const section = screen.getByTestId("privacy-encryption")
    expect(section).toHaveTextContent("鍵を準備すると、個人のデータを、お使いの端末だけが開ける鍵で暗号化します")
    expect(section).toHaveTextContent("守られるもの")
    expect(section).toHaveTextContent("グループのデータ")
    expect(section).toHaveTextContent("パスキーと復旧キーを両方なくすと、個人のデータは運営にも戻せません")
    expect(container).toHaveTextContent("設定画面の「URL のプレビューを表示する」を切ると、URL を送りません")
    expect(container).not.toHaveTextContent(/PRF|E2EE/)
  })

  it("グループのデータの暗号化と、招待先のアドレスの扱い（目的・暗号化・7 日の期限・送った記録）が書いてある（#300）", () => {
    const { container } = render(<PrivacyPolicyPage />)
    const section = screen.getByTestId("privacy-encryption")
    expect(container).toHaveTextContent("最終更新日: 2027年1月1日")
    expect(section).toHaveTextContent("グループのデータは、いつも、メンバーだけが持つグループの鍵で暗号化します")
    // 平文のグループはもうないので、順に切り替えることと、それまでの保存のしかたは書かない（#438）
    expect(section).not.toHaveTextContent(/準備がそろったグループ|暗号化されるまでは/)
    expect(section).not.toHaveTextContent("まだ暗号化していないグループのデータ")
    expect(section).toHaveTextContent("鍵を持つメンバーがだれもいなくなると、運営にも戻せません")
    expect(container).toHaveTextContent("招待先のメールアドレスは、暗号化して保存し")
    expect(container).toHaveTextContent("招待は 7 日で期限が切れ、期限を過ぎたものは順に削除します")
    expect(container).toHaveTextContent("送った記録を 30 日残しますが")
  })

  it("使っている外部のサービスと、それぞれに渡る情報が書いてある（#333）", () => {
    render(<PrivacyPolicyPage />)
    const section = screen.getByTestId("privacy-processors")
    for (const name of ["Vercel", "Neon", "Resend", "Cloudflare", "Upstash"]) expect(section).toHaveTextContent(name)
    expect(section).toHaveTextContent("宛先のメールアドレスと、メールの中身")
    expect(section).toHaveTextContent("本アプリとの通信の内容、IP アドレス、ブラウザの情報")
    expect(section).toHaveTextContent("サーバーに保存するデータ")
    expect(section).toHaveTextContent("長くても 1 日ほどで消えます")
    expect(section).toHaveTextContent("Turnstile）：IP アドレスとブラウザの情報")
  })

  it("プレビューの画像を置いているサイトに、IP アドレスとブラウザの情報が渡ることが書いてある（#333）", () => {
    const { container } = render(<PrivacyPolicyPage />)
    expect(container).toHaveTextContent("画像を置いているサイトから直接読み込みます。このとき、そのサイトに、IP アドレスとブラウザの情報が渡ります")
    expect(container).toHaveTextContent("設定を切ると、画像も読み込みません")
  })

  it("ログインのときに記録する情報・目的・残す期間・暗号化して保存することが書いてある（#306）", () => {
    const { container } = render(<PrivacyPolicyPage />)
    expect(container).toHaveTextContent(
      "ログインの記録：ログインしたときの日時、ログインの方法、IP アドレス、ブラウザの情報（種類やバージョンなど）"
    )
    expect(container).toHaveTextContent("不正ログインの防止と調査")
    expect(container).toHaveTextContent("IP アドレスとブラウザの情報は、暗号化して保存します")
    expect(container).toHaveTextContent("ログインの履歴は 90 日")
    expect(container).toHaveTextContent("ログインコードの送信と入力・パスキーの登録の記録は 30 日")
    expect(container).toHaveTextContent("ログアウトするか期限が切れるまで残し")
  })

  // Scenario: プライバシーポリシーに共有の扱いが出る（#493）
  it("共有した文は端末の中で受け取ることと、サーバーに届く場合があり、届いても読まず残さないことが書いてある", () => {
    render(<PrivacyPolicyPage />)
    const section = screen.getByTestId("privacy-share")
    expect(section).toHaveTextContent("ふつう、お使いの端末の中だけで受け取ります")
    expect(section).toHaveTextContent("アプリの準備ができていないときは、文がサーバーに届く場合があります")
    expect(section).toHaveTextContent("届いた文を、本アプリは読まず、保存も記録もしません")
  })

  // Scenario: 変えた記録がプライバシーポリシーに出る（#462）
  it("メールアドレスを変えた日時と IP と、前のアドレスを照合用の値にしたものを、退会した後も 90 日残すことが書いてある", () => {
    const { container } = render(<PrivacyPolicyPage />)
    expect(container).toHaveTextContent(
      "ログインに使うメールアドレスを変えたときの日時、IP アドレスと、前のメールアドレスを元に戻せない照合用の値に変えたもの"
    )
    const saved = screen.getByTestId("privacy-email-change")
    expect(saved).toHaveTextContent("変えた日時と IP アドレス（暗号化して保存します）と、前のメールアドレスを元に戻せない照合用の値に変えたもの")
    expect(saved).toHaveTextContent("退会した後も含めて 90 日残します")
    expect(screen.getByTestId("privacy-deletion")).toHaveTextContent("メールアドレスを変えた記録は記録した日から 90 日")
    // 宛先ごとの回数の上限の番号も、数えるサービスに渡る
    expect(screen.getByTestId("privacy-processors")).toHaveTextContent("メールの宛先などを表す番号")
  })

  // Scenario: 退会で残るものがプライバシーポリシーに出る（#360）
  it("データの削除に、退会の期限・取り消し・グループに残るもの・記録の期間・控えが書いてあり、完全に削除とは書かない", () => {
    const { container } = render(<PrivacyPolicyPage />)
    const section = screen.getByTestId("privacy-deletion")
    expect(section).toHaveTextContent("設定画面からいつでも退会を申し込めます。申し込みから 7 日後以降に")
    expect(section).toHaveTextContent("それまでは、ログインして取り消せます")
    expect(section).toHaveTextContent("退会した後もグループに残ります")
    expect(section).toHaveTextContent("記録した日から 90 日、ログインコードの送信などの記録は 30 日")
    expect(section).toHaveTextContent("同じ照合用の値と一緒に 1 年残します")
    expect(section).toHaveTextContent("障害からの復旧のための控えに、一時的に残ることがあります")
    expect(container).not.toHaveTextContent(/完全に\s*削除/)
  })

  // Scenario: プライバシーポリシーにお知らせの記録が出る（#376）
  it("お知らせの記録の中身・残す期間・名前を入れないことが書いてある", () => {
    const { container } = render(<PrivacyPolicyPage />)
    expect(container).toHaveTextContent(
      "お知らせの記録：グループへの参加の申し込みや、パスキーの追加、外部のエージェントの操作などが起きたことと、その日時、見た日時"
    )
    expect(container).toHaveTextContent("外部のエージェントの操作では、種類（追加・変更・リストの作成・削除）と件数も")
    expect(container).toHaveTextContent("お知らせの記録は 90 日残し、期限を過ぎたものは順に削除します")
    expect(container).toHaveTextContent("最後の操作や出来事から 90 日です")
    expect(container).toHaveTextContent("グループ・人・リストの名前は入れません")
  })

  // Scenario: 配信のサービスを通ることが書いてある（#376）
  it("プッシュ通知の宛先の保存と消す時期・配信のサービスを通ること・名前を入れないことが書いてある", () => {
    const { container } = render(<PrivacyPolicyPage />)
    expect(container).toHaveTextContent("プッシュ通知の宛先：通知をオンにした端末の、ブラウザが発行する宛先と鍵")
    expect(container).toHaveTextContent(
      "お使いのブラウザの会社（Google・Apple・Mozilla・Microsoft など）の配信のサービスを通ります"
    )
    expect(container).toHaveTextContent("中身は暗号化していて、配信の会社には読めません")
    expect(container).toHaveTextContent("グループ・人・商品の名前は、通知に入れません")
    expect(container).toHaveTextContent(
      "通知の宛先は、暗号化して保存し、通知をオフにするか、ログアウトするか、ログインの期限が切れたときに使うのをやめ、削除します"
    )
  })

  // Scenario: ポリシーで外部のエージェントの扱いが分かる（#304）
  it("外部のエージェントをつないだときに、だれが何を読めるかと、止め方が書いてある", () => {
    const { container } = render(<PrivacyPolicyPage />)
    const section = screen.getByTestId("privacy-agents")
    expect(section).toHaveTextContent("トークンを発行した人だけの機能です。発行しなければ、個人のデータの扱いは変わりません")
    expect(section).toHaveTextContent("呼び出すたびに、その間だけ、届いたトークンで暗号化の鍵を開き、個人のデータを読める状態になります")
    expect(section).toHaveTextContent("エージェントの会社：エージェントが見た商品の名前・数量・タグ・メモなどが渡ります")
    expect(section).toHaveTextContent("「追加と変更」を許すと、エージェントは個人の商品の追加と変更、買い物リストの作成もできます")
    expect(section).toHaveTextContent("「削除」を許すと、個人の商品を消すこともできます。消した商品は元に戻せません")
    expect(section).toHaveTextContent("種類と件数をアプリの中のお知らせに残し、通知をオンにした端末にも知らせます")
    expect(section).toHaveTextContent("エージェントが書いた商品とリストは、サーバーがその鍵で暗号化して保存します")
    expect(section).toHaveTextContent("設定画面の「外部のエージェント」でトークンを取り消してください")
    expect(section).toHaveTextContent("ログアウトしただけでは止まりません")
    // 「共有しません」と「サーバーでは読めなくなります」の例外だとわかる
    expect(container).toHaveTextContent(
      "ユーザーか、外部のエージェントを許可したグループのメンバーが、外部のエージェントをつないだ場合の、エージェントが見た商品"
    )
    expect(screen.getByTestId("privacy-encryption")).toHaveTextContent(
      "外部のエージェントをつないだ場合だけは、エージェントが呼び出している間、サーバーが鍵を開きます。外部のエージェントを許可したグループのデータは、ほかのメンバーがつないだ場合も同じです"
    )
  })

  // Scenario: ポリシーでグループの扱いが分かる（#428）
  it("グループの商品が渡る条件と相手・止められる人・お知らせに残すものと期限が書いてある", () => {
    const { container } = render(<PrivacyPolicyPage />)
    const section = screen.getByTestId("privacy-agents")
    expect(section).toHaveTextContent(
      "オーナーが「外部のエージェント」をオンにし、今いるメンバー全員が許可している間だけです"
    )
    expect(section).toHaveTextContent("トークンの発行のときに「グループの商品も」を付けることも要ります。どちらも最初はオフです")
    expect(section).toHaveTextContent(
      "トークンを発行していない人が書いた商品も、ほかのメンバーのエージェントが呼び出している間はサーバーが読める状態になり、そのエージェントの会社に渡ります"
    )
    expect(section).toHaveTextContent("商品を消せるのは、オーナーが「商品の削除も許す」をオンにしたグループだけです")
    expect(section).toHaveTextContent("一度した許可は、自分では取り消せません。グループで止められるのはオーナーだけで")
    expect(section).toHaveTextContent("オフにすると、次の呼び出しから、だれのエージェントからも使えなくなります。すでに渡ったものは戻りません")
    expect(section).toHaveTextContent("グループを抜けても、書いた商品はグループに残り")
    expect(section).toHaveTextContent(
      "だれのエージェントか・件数・消した商品の名前を、メンバー全員のアプリの中のお知らせに残します。通知をオンにした端末には、エージェントが書き込んだことだけを知らせます"
    )
    expect(section).toHaveTextContent("預ける鍵の仕組みではそのグループのデータも開けるため、止めているのは暗号ではなく")
    expect(section).toHaveTextContent(
      "同じグループのほかのメンバーがトークンを発行したときも同じで、あなたがグループに書いたものも含みます"
    )
    expect(container).toHaveTextContent(
      "商品の名前は、外部のエージェントがグループから消したものだけを、グループの鍵で暗号化して、アプリの中のお知らせに残します"
    )
    expect(container).toHaveTextContent("プッシュ通知には入れません")
    expect(container).toHaveTextContent("だれのエージェントが何件操作したかの記録は、操作した人が退会した後も、ほかのメンバーのお知らせに同じ期限まで残ります")
  })

  // Scenario: プライバシーの説明と利用規約に期限が出る（#299 の段階 6）
  it("最後に使った日時の記録と、使わないまま期限を過ぎたら消すことが、利用規約と同じ文で書いてある", () => {
    vi.stubEnv("DORMANT_PERSONAL_DATA_DAYS", "180")
    vi.stubEnv("DORMANT_PURGE_START", "2027-01-10")
    const { container } = render(<PrivacyPolicyPage />)
    expect(container).toHaveTextContent("最後に使った日時：ログインしたときと、ログインしたままアプリを開いたときやデータを同期したとき（1 日に 1 回まで）の日時")
    render(<TermsOfServicePage />)
    for (const section of [screen.getByTestId("privacy-dormant"), screen.getByTestId("terms-dormant")]) {
      expect(section).toHaveTextContent("アプリを使わないまま 180 日たつと、暗号化されていない個人のリスト・商品・タグを消します")
      expect(section).toHaveTextContent("消す 30 日前と 7 日前に、メールでお知らせします")
      expect(section).toHaveTextContent("グループのデータとアカウントは消えません")
    }
    expect(screen.getByTestId("privacy-dormant")).toHaveTextContent("控えが残っている間だけは、運営が戻せることがあります")
  })

  it("期限が決まっていなければ、消すことは書かない（最後に使った日時の記録は書く）", () => {
    const { container } = render(<PrivacyPolicyPage />)
    render(<TermsOfServicePage />)
    expect(screen.queryByTestId("privacy-dormant")).toBeNull()
    expect(screen.queryByTestId("terms-dormant")).toBeNull()
    expect(container).toHaveTextContent("最後に使った日時：")
  })

  it("持たなくなったプロフィール画像は、収集する情報に出ない（#306）", () => {
    const { container } = render(<PrivacyPolicyPage />)
    expect(container).toHaveTextContent("以前 Google でログインしていた場合は、 そのときに取得した名前・メールアドレス）")
    expect(container).not.toHaveTextContent("プロフィール画像")
  })
})
