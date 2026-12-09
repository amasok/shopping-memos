import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ToastProvider } from "@/contexts/ToastContext";
import { LoadingPage } from "../LoadingSpinner";

/**
 * LoadingPage のスケルトンを壊しにいく（#295）
 */
describe("LoadingPage の攻撃", () => {
  it("status は 1 つだけで、帯は支援技術に出ない（読み上げが 3 回にならない）", () => {
    const { container } = render(<LoadingPage />);
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    const bars = container.querySelectorAll('[role="status"] > *');
    expect(bars.length).toBeGreaterThanOrEqual(1);
    for (const bar of bars) {
      expect(bar).toHaveAttribute("aria-hidden", "true");
      expect(bar.textContent).toBe("");
    }
  });

  it("accessible name は「読み込み中」で、本文テキストを持たない", () => {
    render(<LoadingPage />);
    const status = screen.getByRole("status", { name: "読み込み中" });
    expect(status.textContent).toBe("");
  });

  it("animate-pulse を持つ要素は必ず motion-reduce:animate-none も持つ", () => {
    const { container } = render(<LoadingPage />);
    const pulsing = container.querySelectorAll(".animate-pulse");
    expect(pulsing.length).toBeGreaterThanOrEqual(1);
    for (const el of pulsing)
      expect(el).toHaveClass("motion-reduce:animate-none");
  });

  it("回転するもの（animate-spin・border の丸）が一切ない", () => {
    const { container } = render(<LoadingPage />);
    expect(container.querySelector('[class*="animate-spin"]')).toBeNull();
    expect(container.querySelector('[class*="rounded-full"]')).toBeNull();
  });

  it("トーストの status と同時に出ると role=status の一致は 2 つになる（名前で絞れば 1 つ）", () => {
    render(
      <ToastProvider>
        <LoadingPage />
      </ToastProvider>,
    );
    expect(screen.getAllByRole("status")).toHaveLength(2);
    expect(
      screen.getByRole("status", { name: "読み込み中" }),
    ).toBeInTheDocument();
    // トーストの live region は名前を持たない
    expect(
      screen
        .getAllByRole("status")
        .filter((el) => el.getAttribute("aria-label") === null),
    ).toHaveLength(1);
  });

  it("2 回描画しても帯の数は変わらず、key の警告も出ない", () => {
    const err = console.error;
    const calls: unknown[][] = [];
    console.error = (...a: unknown[]) => void calls.push(a);
    try {
      const { container, rerender } = render(<LoadingPage />);
      const n = container.querySelectorAll("[aria-hidden]").length;
      rerender(<LoadingPage />);
      expect(container.querySelectorAll("[aria-hidden]").length).toBe(n);
    } finally {
      console.error = err;
    }
    expect(calls).toEqual([]);
  });
});
