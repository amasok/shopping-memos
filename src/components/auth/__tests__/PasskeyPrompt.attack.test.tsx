import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";

/**
 * パスキーの登録を勧めるボトムシート: 壊しにいく側のテスト（#61 A5b 6.1）
 */
type ApiResult = { data?: unknown; error?: { code?: string } | null };
type TestUser = { id: string; name: string; email: string };

const state = vi.hoisted(() => ({
  platformResolvers: [] as Array<(ok: boolean) => void>,
  platformImmediate: true,
  auth: {
    user: null as TestUser | null,
    status: "unauthenticated" as
      "authenticated" | "unauthenticated" | "loading",
    sessionCreatedAt: null as Date | null,
  },
  merge: { isMergeCompleted: true, error: null as string | null },
  pathname: "/",
  list: {
    data: [] as { id: string }[] | null,
    isPending: false,
    error: null as unknown,
  },
  addPasskey: vi.fn<(opts: { name: string }) => Promise<ApiResult>>(),
}));

vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => true }));
vi.mock("@/lib/auth/webauthnSupport", () => ({
  hasPlatformAuthenticator: () =>
    state.platformImmediate
      ? Promise.resolve(true)
      : new Promise<boolean>((r) => state.platformResolvers.push(r)),
}));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => state.auth }));
vi.mock("@/contexts/DataMergeContext", () => ({
  useDataMerge: () => state.merge,
}));
vi.mock("next/navigation", () => ({ usePathname: () => state.pathname }));
vi.mock("@/infrastructure/auth/client", () => ({
  authClient: {
    useListPasskeys: () => state.list,
    passkey: { addPasskey: state.addPasskey },
  },
}));

import { PasskeyPrompt, passkeyPromptDismissedKey } from "../PasskeyPrompt";

const TITLE = "次回からパスキーで簡単にログインできます";
const taro: TestUser = { id: "u1", name: "太郎", email: "taro@example.com" };
const hanako: TestUser = {
  id: "u2",
  name: "花子",
  email: "hanako@example.com",
};

function loginAs(user: TestUser, createdAt: Date | null = new Date()) {
  state.auth = { user, status: "authenticated", sessionCreatedAt: createdAt };
}
async function renderPrompt() {
  let r!: ReturnType<typeof render>;
  await act(async () => {
    r = render(<PasskeyPrompt />);
  });
  return r;
}

beforeEach(() => {
  state.platformResolvers = [];
  state.platformImmediate = true;
  state.auth = {
    user: null,
    status: "unauthenticated",
    sessionCreatedAt: null,
  };
  state.merge = { isMergeCompleted: true, error: null };
  state.pathname = "/";
  state.list = { data: [], isPending: false, error: null };
  state.addPasskey.mockReset().mockResolvedValue({ data: {}, error: null });
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("登録を勧めるボトムシート: 出さない場面", () => {
  it.each(["/login", "/onboarding", "/~offline"])(
    "%s では勧めない",
    async (path) => {
      state.pathname = path;
      loginAs(taro);
      await renderPrompt();
      expect(screen.queryByText(TITLE)).toBeNull();
    },
  );

  it("ゲストのデータの取り込みの途中は勧めず、取り込みが終わると出る", async () => {
    state.merge = { isMergeCompleted: false, error: null };
    loginAs(taro);
    const { rerender } = await renderPrompt();
    expect(screen.queryByText(TITLE)).toBeNull();
    state.merge = { isMergeCompleted: true, error: null };
    await act(async () => rerender(<PasskeyPrompt />));
    expect(screen.getByText(TITLE)).toBeInTheDocument();
  });

  it("ログインの状態を確かめている間（loading）は勧めない", async () => {
    state.auth = {
      user: taro,
      status: "loading",
      sessionCreatedAt: new Date(),
    };
    await renderPrompt();
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it("ログインの時刻が分からないセッションでは勧めない", async () => {
    loginAs(taro, null);
    await renderPrompt();
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it("ちょうど 600 秒前のログインでは勧めず、599 秒前なら勧める", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    loginAs(taro, new Date(now - 600_000));
    const first = await renderPrompt();
    expect(screen.queryByText(TITLE)).toBeNull();
    first.unmount();
    loginAs(taro, new Date(now - 599_000));
    await renderPrompt();
    expect(screen.getByText(TITLE)).toBeInTheDocument();
  });

  it("ログアウトしたら、開いていたボトムシートは消える", async () => {
    loginAs(taro);
    const { rerender } = await renderPrompt();
    expect(screen.getByText(TITLE)).toBeInTheDocument();
    state.auth = {
      user: null,
      status: "unauthenticated",
      sessionCreatedAt: null,
    };
    await act(async () => rerender(<PasskeyPrompt />));
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it("ログイン画面に移ると消え、戻ると（閉じていなければ）また出る", async () => {
    loginAs(taro);
    const { rerender } = await renderPrompt();
    state.pathname = "/login";
    await act(async () => rerender(<PasskeyPrompt />));
    expect(screen.queryByText(TITLE)).toBeNull();
    state.pathname = "/";
    await act(async () => rerender(<PasskeyPrompt />));
    expect(screen.getByText(TITLE)).toBeInTheDocument();
  });

  it("端末の判定が終わる前にユーザーが別の人に切り替わっても、前の人の判定では出さない", async () => {
    state.platformImmediate = false;
    loginAs(taro);
    const { rerender } = await renderPrompt();
    loginAs(hanako);
    await act(async () => rerender(<PasskeyPrompt />));
    // 前のユーザーの判定が遅れて「使える」で返る
    await act(async () => {
      state.platformResolvers[0](true);
    });
    expect(screen.queryByText(TITLE)).toBeNull();
    await act(async () => {
      state.platformResolvers[1](true);
    });
    expect(screen.getByText(TITLE)).toBeInTheDocument();
  });

  it("アンマウントのあとで端末の判定が返っても何も起きない", async () => {
    state.platformImmediate = false;
    loginAs(taro);
    const { unmount } = await renderPrompt();
    unmount();
    await act(async () => {
      state.platformResolvers[0](true);
    });
    expect(screen.queryByText(TITLE)).toBeNull();
  });
});

describe("登録を勧めるボトムシート: localStorage が使えない端末", () => {
  it("読み出しで例外が出ても、勧める（クラッシュしない）", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    loginAs(taro);
    await renderPrompt();
    expect(screen.getByText(TITLE)).toBeInTheDocument();
  });

  it("書き込みで例外が出ても、「あとで」でその場では閉じる", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    loginAs(taro);
    await renderPrompt();
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-prompt-later"));
    });
    expect(screen.queryByText(TITLE)).toBeNull();
  });
});

describe("登録を勧めるボトムシート: 登録の失敗", () => {
  it.each([
    ["ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED", "もう登録されています"],
    ["PASSKEY_LIMIT", "上限"],
    ["PASSKEY_CHANGE_LIMIT", "上限"],
    ["SESSION_NOT_FRESH", "ログインし直してから、設定画面で追加できます"],
    [undefined, "中止"],
  ])(
    "登録が %s で断られたら、案内を出して開いたままにし、「あとで」は覚えない",
    async (code, text) => {
      state.addPasskey.mockResolvedValue({ data: null, error: { code } });
      loginAs(taro);
      await renderPrompt();
      await act(async () => {
        fireEvent.click(screen.getByTestId("passkey-prompt-register"));
      });
      expect(screen.getByTestId("passkey-prompt-error")).toHaveTextContent(
        text,
      );
      expect(screen.getByTestId("passkey-prompt-register")).toBeEnabled();
      expect(localStorage.getItem(passkeyPromptDismissedKey("u1"))).toBeNull();
    },
  );

  it("失敗のあとにもう一度押すと、エラーの表示は消えて再び登録を試す", async () => {
    state.addPasskey.mockResolvedValueOnce({
      data: null,
      error: { code: "X" },
    });
    loginAs(taro);
    await renderPrompt();
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-prompt-register"));
    });
    expect(screen.getByTestId("passkey-prompt-error")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-prompt-register"));
    });
    expect(state.addPasskey).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("passkey-prompt")).toBeNull();
    expect(screen.getByTestId("passkey-prompt-registered")).toBeInTheDocument();
  });

  it("処理中に連打しても、登録は 1 回だけ", async () => {
    let resolve: (r: ApiResult) => void = () => {};
    state.addPasskey.mockImplementation(
      () => new Promise<ApiResult>((r) => (resolve = r)),
    );
    loginAs(taro);
    await renderPrompt();
    const button = screen.getByTestId("passkey-prompt-register");
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        fireEvent.click(button);
      });
    }
    expect(state.addPasskey).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("passkey-prompt-later")).toBeDisabled();
    await act(async () => resolve({ data: {}, error: null }));
  });

  it("パスキーの名前に端末の種類が付く（iPad を名乗る Mac も）", async () => {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
    });
    Object.defineProperty(navigator, "maxTouchPoints", {
      configurable: true,
      value: 5,
    });
    loginAs(taro);
    await renderPrompt();
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-prompt-register"));
    });
    expect(state.addPasskey).toHaveBeenCalledWith(expect.objectContaining({ name: "iPad" }));
    Object.defineProperty(navigator, "maxTouchPoints", {
      configurable: true,
      value: 0,
    });
  });
});
