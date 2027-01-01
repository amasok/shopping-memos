import { AppLayout } from "@/components/layouts/AppLayout"
import { Header } from "@/components/layouts/Header"
import { dormantPurgeMessages, E2EE_MESSAGES, NOT_PROTECTED, PROTECTED } from "@/components/features/e2ee/messages"
import { PageContainer } from "@/components/ui"
import { dormantPurgeConfig } from "@/infrastructure/env/switches"

export default function PrivacyPolicyPage() {
  const dormantDays = dormantPurgeConfig()?.days
  const dormant = dormantDays && dormantPurgeMessages(dormantDays)
  return (
    <AppLayout showBottomNav={false}>
      <Header title="プライバシーポリシー" showBackButton backHref="/settings" />
      <PageContainer>
        <div className="selectable prose prose-sm max-w-none">
          <div className="rounded-xl bg-white p-6 shadow-sm">
            <p className="text-sm text-gray-500 mb-6">最終更新日: 2027年1月1日</p>

            <section className="mb-8">
              <h2 className="text-lg font-bold text-gray-900 mb-3">1. はじめに</h2>
              <p className="text-gray-700 leading-relaxed">
                「買い物メモ」（以下「本アプリ」）は、ユーザーのプライバシーを尊重し、
                個人情報の保護に努めます。本ポリシーでは、本アプリが収集する情報と
                その利用方法について説明します。
              </p>
            </section>

            <section className="mb-8">
              <h2 className="text-lg font-bold text-gray-900 mb-3">2. 収集する情報</h2>
              <p className="text-gray-700 leading-relaxed mb-3">
                本アプリでは、以下の情報を収集します：
              </p>
              <ul className="list-disc list-inside text-gray-700 space-y-2">
                <li>
                  <strong>アカウント情報</strong>：ログインに使うメールアドレス、表示名、
                  パスキーを登録した場合はその公開鍵と名前（以前 Google でログインしていた場合は、
                  そのときに取得した名前・メールアドレス）
                </li>
                <li>
                  <strong>アプリデータ</strong>：買いたいもの、タグ、買い物リスト、
                  購入履歴などのユーザーが作成したデータ
                </li>
                <li>
                  <strong>グループ情報</strong>：グループ名、メンバー情報、外部のエージェントに使わせる設定と、メンバーが許可した日時
                </li>
                <li>
                  <strong>招待先のメールアドレス</strong>：暗号化したグループにメールで招待したときの、相手のメールアドレスと、招待のメールを送った日時、送った人の IP アドレス
                </li>
                <li>
                  <strong>ログインの記録</strong>：ログインしたときの日時、ログインの方法、IP アドレス、ブラウザの情報（種類やバージョンなど）。ログインコードの送信と入力、パスキーの登録のときの日時と IP アドレス。ログインに使うメールアドレスを変えたときの日時、IP アドレスと、前のメールアドレスを元に戻せない照合用の値に変えたもの
                </li>
                <li>
                  <strong>最後に使った日時</strong>：ログインしたときと、ログインしたままアプリを開いたときやデータを同期したとき（1 日に 1 回まで）の日時
                </li>
                <li>
                  <strong>お知らせの記録</strong>：グループへの参加の申し込みや、パスキーの追加、外部のエージェントの操作などが起きたことと、その日時、見た日時。外部のエージェントの操作では、種類（追加・変更・リストの作成・削除）と件数も。グループの商品の追加・変更・削除では、だれのエージェントかと、消した商品の名前（グループの鍵で暗号化したもの）も
                </li>
                <li>
                  <strong>プッシュ通知の宛先</strong>：通知をオンにした端末の、ブラウザが発行する宛先と鍵
                </li>
              </ul>
            </section>

            <section className="mb-8">
              <h2 className="text-lg font-bold text-gray-900 mb-3">3. 情報の利用目的</h2>
              <p className="text-gray-700 leading-relaxed mb-3">
                収集した情報は、以下の目的で利用します：
              </p>
              <ul className="list-disc list-inside text-gray-700 space-y-2">
                <li>本アプリの機能提供（買い物リストの管理、同期）</li>
                <li>グループメンバー間でのデータ共有</li>
                <li>ユーザー認証とアカウント管理</li>
                <li>不正ログインの防止と調査</li>
                <li>長く使われていないアカウントの、暗号化されていない個人のデータの削除（最後に使った日時）</li>
              </ul>
            </section>

            <section className="mb-8">
              <h2 className="text-lg font-bold text-gray-900 mb-3">4. 情報の共有</h2>
              <p className="text-gray-700 leading-relaxed">
                本アプリは、ユーザーの個人情報を第三者に販売、貸与、または共有しません。
                ただし、以下の場合を除きます：
              </p>
              <ul className="list-disc list-inside text-gray-700 space-y-2 mt-3">
                <li>ユーザーが参加するグループのメンバーへの共有データ</li>
                <li>ユーザーか、外部のエージェントを許可したグループのメンバーが、外部のエージェントをつないだ場合の、エージェントが見た商品（「9. 外部のエージェント」）</li>
                <li>URL のプレビューの画像を読み込んだ場合の、画像を置いているサイト（「10. URL のプレビュー」）</li>
                <li>本アプリを動かすために使っている、下の外部のサービス</li>
                <li>法令に基づく開示要請があった場合</li>
              </ul>
              <div className="mt-3" data-testid="privacy-processors">
                <p className="text-gray-700 leading-relaxed mb-3">
                  本アプリは、次の外部のサービスを使っています。それぞれに、動かすのに必要な情報だけが渡ります：
                </p>
                <ul className="list-disc list-inside text-gray-700 space-y-2">
                  <li>
                    <strong>Vercel</strong>（アプリの配信とサーバー）：本アプリとの通信の内容、IP アドレス、ブラウザの情報
                  </li>
                  <li>
                    <strong>Neon</strong>（データベース）：サーバーに保存するデータ（「2. 収集する情報」「8. データの暗号化」）
                  </li>
                  <li>
                    <strong>Resend</strong>（メールの送信）：宛先のメールアドレスと、メールの中身（ログインコード、招待した人の表示名など）
                  </li>
                  <li>
                    <strong>Cloudflare</strong>（ログインの画面で、人の操作かを確かめる Turnstile）：IP アドレスとブラウザの情報
                  </li>
                  <li>
                    <strong>Upstash</strong>（短い時間に使いすぎていないかを数える）：IP アドレスか、利用者・グループ・メールの宛先などを表す番号と、使った回数。長くても 1 日ほどで消えます
                  </li>
                </ul>
              </div>
              <p className="text-gray-700 leading-relaxed mt-3">
                プッシュ通知をオンにすると、通知は、お使いのブラウザの会社（Google・Apple・Mozilla・Microsoft など）の配信のサービスを通ります。中身は暗号化していて、配信の会社には読めません。グループ・人・商品の名前は、通知に入れません。
              </p>
            </section>

            <section className="mb-8">
              <h2 className="text-lg font-bold text-gray-900 mb-3">5. データの保存</h2>
              <p className="text-gray-700 leading-relaxed">
                ゲストモード（未ログイン）では、データはお使いのデバイスにのみ保存されます。
                ログイン後は、データはサーバーに安全に保存され、複数デバイス間で同期されます。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3" data-testid="privacy-share">
                ほかのアプリの「共有」で本アプリに送った文は、ふつう、お使いの端末の中だけで受け取ります。
                ブラウザのデータを消した直後など、アプリの準備ができていないときは、文がサーバーに届く場合があります（通信は HTTPS で暗号化されますが、「8. データの暗号化」の、お使いの端末だけが開ける鍵では暗号化されません）。
                届いた文を、本アプリは読まず、保存も記録もしません。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3">
                ログインの記録のうち、IP アドレスとブラウザの情報は、暗号化して保存します。ログインの履歴は 90 日、ログインコードの送信と入力・パスキーの登録の記録は 30 日、ログイン中の端末の情報は、ログアウトするか期限が切れるまで残し、期限を過ぎたものは順に削除します。運営者がこれらの内容を見るのは、不正ログインの調査に必要なときだけです。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3" data-testid="privacy-email-change">
                ログインに使うメールアドレスを変えると、変えた日時と IP アドレス（暗号化して保存します）と、前のメールアドレスを元に戻せない照合用の値に変えたものを、不正ログインの調査のために、退会した後も含めて 90 日残します。期限を過ぎたものは順に削除します。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3">
                招待先のメールアドレスは、暗号化して保存し、招待のメールを送ること、招待された人かを確かめること、招待した人の画面に出すことだけに使います。招待は 7 日で期限が切れ、期限を過ぎたものは順に削除します。相手が参加するか、招待を取り消すか断ったときは、その時点で削除します。メールを送りすぎないように、送った記録を 30 日残しますが、そこではメールアドレスを、元に戻せない照合用の値に変えています。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3">
                お知らせの記録は 90 日残し、期限を過ぎたものは順に削除します。まだ見ていない同じお知らせにまとめたときは、最後の操作や出来事から 90 日です。
                グループ・人・リストの名前は入れません。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3">
                商品の名前は、外部のエージェントがグループから消したものだけを、グループの鍵で暗号化して、アプリの中のお知らせに残します。エージェントが呼び出している間のほかは、サーバーには読めません。プッシュ通知には入れません。
                この名前と、だれのエージェントが何件操作したかの記録は、操作した人が退会した後も、ほかのメンバーのお知らせに同じ期限まで残ります。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3">
                通知の宛先は、暗号化して保存し、通知をオフにするか、ログアウトするか、ログインの期限が切れたときに使うのをやめ、削除します。
              </p>
            </section>

            <section className="mb-8" data-testid="privacy-deletion">
              <h2 className="text-lg font-bold text-gray-900 mb-3">6. データの削除</h2>
              <p className="text-gray-700 leading-relaxed">
                ユーザーは、設定画面からいつでも退会を申し込めます。申し込みから 7 日後以降に、アカウントと個人のデータをサーバーから削除します。それまでは、ログインして取り消せます。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3">
                グループに追加した商品・タグ・リストは、ほかのメンバーが使い続けられるように、退会した後もグループに残ります。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3">
                不正ログインの調査のため、ログインの履歴と、メールアドレスを変えた記録は記録した日から 90 日、ログインコードの送信などの記録は 30 日、退会した後も残し、期限を過ぎたものは順に削除します。このとき、メールアドレスは、元に戻せない照合用の値に変えています。運営者がこの記録を見たときは、見たことの記録を、同じ照合用の値と一緒に 1 年残します。
              </p>
              {dormant && (
                <p className="text-gray-700 leading-relaxed mt-3" data-testid="privacy-dormant">
                  {dormant.rule}（控えが残っている間だけは、運営が戻せることがあります）。{dormant.notice}。{dormant.kept}。
                  お知らせを送った日時は記録し、またアプリを使ったときか、データを消したときに削除します。
                </p>
              )}
              <p className="text-gray-700 leading-relaxed mt-3">
                削除したデータは、障害からの復旧のための控えに、一時的に残ることがあります。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3">
                ゲストモードのデータは、ブラウザのデータを消去することで削除できます。
              </p>
            </section>

            <section className="mb-8">
              <h2 className="text-lg font-bold text-gray-900 mb-3">7. セキュリティ</h2>
              <p className="text-gray-700 leading-relaxed">
                本アプリは、ユーザーの情報を保護するために適切なセキュリティ対策を
                講じています。すべての通信はHTTPSで暗号化されています。
              </p>
            </section>

            <section className="mb-8" data-testid="privacy-encryption">
              <h2 className="text-lg font-bold text-gray-900 mb-3">8. データの暗号化</h2>
              <p className="text-gray-700 leading-relaxed mb-3">
                ログインして鍵を準備すると、個人のデータを、お使いの端末だけが開ける鍵で暗号化します。
                前からあるデータは、鍵が開いている間に順に暗号化します。
              </p>
              <p className="text-gray-700 leading-relaxed mb-3">
                グループのデータは、いつも、メンバーだけが持つグループの鍵で暗号化します。
              </p>
              <h3 className="font-bold text-gray-900 mb-2">守られるもの</h3>
              <ul className="list-disc list-inside text-gray-700 space-y-2 mb-3">
                {PROTECTED.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
              <h3 className="font-bold text-gray-900 mb-2">守られないもの</h3>
              <ul className="list-disc list-inside text-gray-700 space-y-2 mb-3">
                {NOT_PROTECTED.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
              <h3 className="font-bold text-gray-900 mb-2">鍵をなくしたとき</h3>
              <p className="text-gray-700 leading-relaxed">
                <strong>{E2EE_MESSAGES.loss}。</strong>
                {E2EE_MESSAGES.groupLoss}。
                鍵そのものと復旧キーは、サーバーに送りません。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3">
                外部のエージェントをつないだ場合だけは、エージェントが呼び出している間、サーバーが鍵を開きます。外部のエージェントを許可したグループのデータは、ほかのメンバーがつないだ場合も同じです（「9. 外部のエージェント」）。
              </p>
            </section>

            <section className="mb-8" data-testid="privacy-agents">
              <h2 className="text-lg font-bold text-gray-900 mb-3">9. 外部のエージェント</h2>
              <p className="text-gray-700 leading-relaxed mb-3">
                設定画面でトークンを発行すると、AI などの外部のエージェントから、個人の商品を見られるようになります。
                発行のときに「追加と変更」を許すと、エージェントは個人の商品の追加と変更、買い物リストの作成もできます。
                「削除」を許すと、個人の商品を消すこともできます。消した商品は元に戻せません。
                エージェントが追加・変更・リストの作成・削除をしたときは、種類と件数をアプリの中のお知らせに残し、通知をオンにした端末にも知らせます。
                トークンを発行した人だけの機能です。発行しなければ、個人のデータの扱いは変わりません。
              </p>
              <ul className="list-disc list-inside text-gray-700 space-y-2 mb-3">
                <li>
                  <strong>サーバー</strong>：エージェントが呼び出すたびに、その間だけ、届いたトークンで暗号化の鍵を開き、個人のデータを読める状態になります。エージェントが書いた商品とリストは、サーバーがその鍵で暗号化して保存します。トークンと開いた鍵は、保存も記録もしません
                </li>
                <li>
                  <strong>エージェントの会社</strong>：エージェントが見た商品の名前・数量・タグ・メモなどが渡ります。渡った後の扱いは、その会社の決まりによります
                </li>
              </ul>
              <h3 className="font-bold text-gray-900 mb-2">グループの商品</h3>
              <p className="text-gray-700 leading-relaxed mb-3">
                グループの商品をエージェントから使えるのは、暗号化したグループで、オーナーが「外部のエージェント」をオンにし、今いるメンバー全員が許可している間だけです。
                使う人が、トークンの発行のときに「グループの商品も」を付けることも要ります。どちらも最初はオフです。
                オンのグループだと知らされたうえで参加した人は、許可したことになります。
              </p>
              <ul className="list-disc list-inside text-gray-700 space-y-2 mb-3">
                <li>
                  <strong>渡るもの</strong>：許可したグループでは、トークンを発行していない人が書いた商品も、ほかのメンバーのエージェントが呼び出している間はサーバーが読める状態になり、そのエージェントの会社に渡ります。グループの名前も渡ります。抜けた人が書いた商品も、グループに残っていれば同じです
                </li>
                <li>
                  <strong>できること</strong>：トークンで許した操作だけです。商品を消せるのは、オーナーが「商品の削除も許す」をオンにしたグループだけです。オーナーは、メンバーの許可を取り直さずに、これをオンにできます。消した商品は元に戻せません
                </li>
                <li>
                  <strong>止め方</strong>：一度した許可は、自分では取り消せません。グループで止められるのはオーナーだけで、オフにすると、次の呼び出しから、だれのエージェントからも使えなくなります。すでに渡ったものは戻りません。グループを抜けても、書いた商品はグループに残り、残った全員が許可していれば使われます
                </li>
                <li>
                  <strong>お知らせ</strong>：エージェントがグループの商品を追加・変更・削除すると、だれのエージェントか・件数・消した商品の名前を、メンバー全員のアプリの中のお知らせに残します。通知をオンにした端末には、エージェントが書き込んだことだけを知らせます
                </li>
                <li>
                  <strong>許可していないグループ</strong>：エージェントには渡しません。ただし、預ける鍵の仕組みではそのグループのデータも開けるため、止めているのは暗号ではなく、本アプリの決まりです。同じグループのほかのメンバーがトークンを発行したときも同じで、あなたがグループに書いたものも含みます
                </li>
              </ul>
              <h3 className="font-bold text-gray-900 mb-2">トークンの保存と取り消し</h3>
              <p className="text-gray-700 leading-relaxed mb-3">
                サーバーには、トークンの名前、できること、作った日時、期限、最後に使った日時と、トークンがないと開けない形に包んだ鍵を保存します。期限が切れると包んだ鍵を消し、その 30 日後から順に、残りの記録も削除します。
              </p>
              <p className="text-gray-700 leading-relaxed">
                自分のエージェントを止めるときは、設定画面の「外部のエージェント」でトークンを取り消してください。取り消すと、トークンの記録と包んだ鍵を削除し、次の呼び出しから使えなくなります。ログアウトしただけでは止まりません。すでにエージェントの会社に渡ったものは、取り消しても戻りません。
              </p>
            </section>

            <section className="mb-8">
              <h2 className="text-lg font-bold text-gray-900 mb-3">10. URL のプレビュー</h2>
              <p className="text-gray-700 leading-relaxed">
                メモに URL を書くと、ページの題名や画像を表示するために、その URL をサーバーに送ります。
                サーバーは URL を記録しません。設定画面の「URL のプレビューを表示する」を切ると、URL を送りません。
              </p>
              <p className="text-gray-700 leading-relaxed mt-3">
                プレビューの画像は、お使いのブラウザが、画像を置いているサイトから直接読み込みます。このとき、そのサイトに、IP アドレスとブラウザの情報が渡ります。グループのほかのメンバーが書いた URL でも同じです。設定を切ると、画像も読み込みません。
              </p>
            </section>

            <section className="mb-8">
              <h2 className="text-lg font-bold text-gray-900 mb-3">11. ポリシーの変更</h2>
              <p className="text-gray-700 leading-relaxed">
                本ポリシーは、必要に応じて更新されることがあります。
                重要な変更がある場合は、アプリ内でお知らせします。
              </p>
            </section>

            <section>
              <h2 className="text-lg font-bold text-gray-900 mb-3">12. お問い合わせ</h2>
              <p className="text-gray-700 leading-relaxed">
                本ポリシーに関するご質問は、アプリの開発者までお問い合わせください。
              </p>
            </section>
          </div>
        </div>
      </PageContainer>
    </AppLayout>
  )
}
