/** 公開鍵から作った 20 桁の確認番号（#300）。申し込んだ人とオーナーの画面に、同じ形で出す */
export function ConfirmationNumber({ value }: { value: string }) {
  return (
    <p className="mt-2 text-sm text-gray-600">
      確認番号
      <span
        className="selectable mt-0.5 block text-lg font-bold tabular-nums tracking-wide text-gray-900"
        data-testid="confirmation-number"
      >
        {value}
      </span>
    </p>
  )
}
