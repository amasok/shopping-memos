import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
vi.mock("../BottomNav", () => ({
  BottomNav: () => <nav data-testid="bottom-nav" />,
}));

import { AppLayout } from "../AppLayout";

describe("AppLayout のフェードインの付く場所（#295）", () => {
  it.each([
    ["下のナビあり", { showBottomNav: true }],
    [
      "下のナビなし・FAB・下のバー",
      { showBottomNav: false, hasFab: true, hasBottomBar: true },
    ],
  ])("%s: animate-app-fade-in が付くのは main 1 つだけ", (_n, props) => {
    const { container } = render(<AppLayout {...props}>本文</AppLayout>);
    const faded = container.querySelectorAll(".animate-app-fade-in");
    expect(faded).toHaveLength(1);
    expect(faded[0].tagName).toBe("MAIN");
    expect(faded[0].querySelector("nav")).toBeNull();
  });
});
