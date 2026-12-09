export default function OfflinePage() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-2 p-6 pt-[calc(1.5rem+env(safe-area-inset-top))] text-center">
      <h1 className="text-xl font-bold">オフラインです</h1>
      <p className="text-sm text-gray-600">
        このページはまだ保存されていません。ネットワークに接続してからもう一度開いてください。
      </p>
    </main>
  )
}
