import { ProblemScreen } from "@/components/layouts/ProblemScreen"

/** ない URL を開いたとき（#46） */
export default function NotFoundPage() {
  return (
    <ProblemScreen title="ページが見つかりません" showHomeLink>
      URL が間違っているか、ページがなくなっています。
    </ProblemScreen>
  )
}
