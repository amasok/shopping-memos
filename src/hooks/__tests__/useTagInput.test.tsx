import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { ChangeEvent } from "react"

const h = vi.hoisted(() => ({ createTag: vi.fn(), showError: vi.fn() }))
vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: h.createTag }) }))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: h.showError }) }))

import { useTagInput, type UseTagInputOptions } from "../useTagInput"

type Props = { groupId?: string; tags?: { id: string; name: string; groupId?: string }[] }

function setup(initial: Props = {}, options?: UseTagInputOptions) {
  const hook = renderHook(({ groupId, tags = [] }: Props) => useTagInput(groupId, tags, options), {
    initialProps: initial,
  })
  const type = (value: string) =>
    act(() => hook.result.current.inputProps.onChange({ target: { value } } as ChangeEvent<HTMLInputElement>))
  return { ...hook, type }
}

function pendingCreate() {
  let resolve!: (tag: { id: string }) => void
  h.createTag.mockReturnValueOnce(new Promise((r) => (resolve = r)))
  return (id: string) => act(async () => resolve({ id }))
}

beforeEach(() => {
  h.createTag.mockReset().mockResolvedValue({ id: "t-new" })
  h.showError.mockReset()
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("useTagInput", () => {
  it("前後の空白を除いてグループに作り、onPick に渡して閉じる", async () => {
    const onPick = vi.fn()
    const { result, type } = setup({ groupId: "g1" }, { onPick })
    act(() => result.current.open())
    type(" お菓子 ")
    await act(() => result.current.add())
    expect(h.createTag).toHaveBeenCalledWith({ name: "お菓子", groupId: "g1" })
    expect(onPick).toHaveBeenCalledWith({ id: "t-new", name: "お菓子" })
    expect(result.current.isOpen).toBe(false)
    expect(result.current.inputProps.value).toBe("")
  })

  it("同じグループに同じ名前のタグがあれば、作らずにそれを渡す", async () => {
    const onPick = vi.fn()
    const own = { id: "t1", name: "野菜", groupId: "g1" }
    const { result, type } = setup({ groupId: "g1", tags: [{ id: "t0", name: "野菜" }, own] }, { onPick })
    type("野菜")
    await act(() => result.current.add())
    expect(h.createTag).not.toHaveBeenCalled()
    expect(onPick).toHaveBeenCalledWith(own)
  })

  it("書けない名前は作らずに理由を出し、入力を変えると消える", async () => {
    const { result, type } = setup()
    type("a\u0000b")
    await act(() => result.current.add())
    expect(h.createTag).not.toHaveBeenCalled()
    expect(result.current.error).toBeTruthy()
    expect(result.current.inputProps["aria-invalid"]).toBe(true)
    type("ab")
    expect(result.current.error).toBeNull()
  })

  it("作れなかったら知らせ、入力は開いたまま残す", async () => {
    h.createTag.mockRejectedValueOnce(new Error("boom"))
    const onPick = vi.fn()
    const { result, type } = setup({}, { onPick, failurePhrase: "作れません" })
    act(() => result.current.open())
    type("お菓子")
    await act(() => result.current.add())
    expect(h.showError).toHaveBeenCalledWith("作れません")
    expect(result.current.isOpen).toBe(true)
    expect(result.current.inputProps.value).toBe("お菓子")
    expect(result.current.isCreating).toBe(false)
    expect(onPick).not.toHaveBeenCalled()
  })

  it("作っている間にグループが変わったら、作ったタグを渡さない", async () => {
    const finish = pendingCreate()
    const onPick = vi.fn()
    const { result, type, rerender } = setup({ groupId: "g1" }, { onPick })
    type("お菓子")
    act(() => void result.current.add())
    expect(result.current.isCreating).toBe(true)
    rerender({ groupId: "g2" })
    await finish("t-g1")
    expect(onPick).not.toHaveBeenCalled()
  })

  it("作り終わって描き直される前にもう一度押されても 2 つ作らず、次の入力ではまた作れる", async () => {
    const { result, type } = setup()
    type("お菓子")
    // 描き直される前の add を続けて呼ぶ
    const { add } = result.current
    await act(async () => {
      await add()
      await add()
    })
    expect(h.createTag).toHaveBeenCalledTimes(1)

    type("飲み物")
    await act(() => result.current.add())
    expect(h.createTag).toHaveBeenLastCalledWith({ name: "飲み物", groupId: undefined })
    expect(h.createTag).toHaveBeenCalledTimes(2)
  })

  it("作っている間に閉じて開き直した入力は、作り終わっても閉じない", async () => {
    const finish = pendingCreate()
    const { result, type } = setup()
    act(() => result.current.open())
    type("お菓子")
    act(() => void result.current.add())
    act(() => result.current.close())
    act(() => result.current.open())
    type("飲み物")
    await finish("t-new")
    expect(result.current.isOpen).toBe(true)
    expect(result.current.inputProps.value).toBe("飲み物")
  })
})
