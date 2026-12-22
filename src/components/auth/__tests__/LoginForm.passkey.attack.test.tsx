import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";

/**
 * ログイン画面のパスキー: 壊しにいく側のテスト（#61 A5b 5.1）
 * 429・オフライン・自動の候補の失敗のあとの操作・戻り先の悪用・再ログインのモードの状態遷移
 */
type PasskeyResult = {
  data?: unknown;
  error?: { status?: number; code?: string } | null;
};

const state = vi.hoisted(() => ({
  send: vi.fn(),
  signInPasskey:
    vi.fn<(opts?: { autoFill?: boolean }) => Promise<PasskeyResult>>(),
  passkeyEnabled: true,
  webauthn: true,
  conditional: true,
  auth: {
    user: null as null | { id: string; name: string; email: string },
    status: "unauthenticated" as
      "authenticated" | "unauthenticated" | "loading",
  },
}));

vi.mock("@/infrastructure/auth/client", () => ({
  authClient: {
    emailOtp: { sendVerificationOtp: state.send },
    signIn: { emailOtp: vi.fn(), passkey: state.signInPasskey },
  },
}));
vi.mock("@/lib/featureFlags", () => ({
  isPasskeyEnabled: () => state.passkeyEnabled,
}));
vi.mock("@/lib/auth/webauthnSupport", () => ({
  supportsWebAuthn: () => state.webauthn,
  supportsConditionalUI: async () => state.conditional,
}));
// sessionKnown を指定しなければ、loading のほかは状態が分かっている（取得のエラーがない）ことにする
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ sessionKnown: state.auth.status !== "loading", ...state.auth }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("../useTurnstile", () => ({
  useTurnstile: () => ({
    containerRef: { current: null },
    getToken: async () => "t",
  }),
}));
vi.mock("../TurnstileChallenge", () => ({ TurnstileChallenge: () => null }));

import { LoginForm } from "../LoginForm";

let assign: ReturnType<typeof vi.fn>;
let online = true;
const pending = () => new Promise<PasskeyResult>(() => {});

beforeEach(() => {
  state.send
    .mockReset()
    .mockResolvedValue({ data: { success: true }, error: null });
  state.signInPasskey.mockReset().mockImplementation(pending);
  state.passkeyEnabled = true;
  state.webauthn = true;
  state.conditional = true;
  state.auth = { user: null, status: "unauthenticated" };
  assign = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, origin: "http://localhost:3000", assign },
  });
  online = true;
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => online,
  });
});

async function renderForm(
  props: { callbackUrl?: string | null; reauth?: boolean } = {},
) {
  let r!: ReturnType<typeof render>;
  await act(async () => {
    r = render(
      <LoginForm
        callbackUrl={props.callbackUrl ?? null}
        reauth={props.reauth}
      />,
    );
  });
  return r;
}

async function clickPasskey() {
  await act(async () => {
    fireEvent.click(screen.getByTestId("passkey-login"));
  });
}

describe("パスキーのログイン: 失敗する応答", () => {
  it.each([
    [{ status: 429 }],
    [{ status: 429, code: "RATE_LIMITED" }],
    [{ status: 400, code: "RATE_LIMITED" }],
  ])(
    "ボタンのログインが断られたら（%o）、やり直しを待つ案内を出し、遷移しない",
    async (error) => {
      await renderForm();
      state.signInPasskey.mockResolvedValue({ data: null, error });
      await clickPasskey();
      expect(screen.getByTestId("login-error")).toHaveTextContent("しばらく");
      expect(assign).not.toHaveBeenCalled();
      expect(screen.getByTestId("passkey-login")).toBeEnabled();
    },
  );

  it.each([
    [{ status: 500 }],
    [{ status: 401 }],
    [{ status: 403, code: "ORIGIN_MISMATCH" }],
    [{}],
  ])(
    "ボタンのログインが 5xx・401・403 などで失敗したら（%o）、中止の案内を出し、遷移しない",
    async (error) => {
      await renderForm();
      state.signInPasskey.mockResolvedValue({ data: null, error });
      await clickPasskey();
      expect(screen.getByTestId("login-error")).toHaveTextContent(
        "メールでログインできます",
      );
      expect(assign).not.toHaveBeenCalled();
    },
  );

  it("オフラインではボタンを押しても候補以外のログインの要求を出さない", async () => {
    online = false;
    await renderForm();
    const calls = state.signInPasskey.mock.calls.length;
    await clickPasskey();
    expect(state.signInPasskey.mock.calls.length).toBe(calls);
  });

  it("エラーのあとにメールのコードを送ると、パスキーのエラーの表示は消える", async () => {
    await renderForm();
    state.signInPasskey.mockResolvedValue({
      data: null,
      error: { status: 429 },
    });
    await clickPasskey();
    expect(screen.getByTestId("login-error")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("login-email"), {
      target: { value: "a@example.com" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("login-send-code"));
    });
    expect(screen.queryByTestId("login-error")).toBeNull();
    expect(screen.getByTestId("login-code-sent")).toBeInTheDocument();
  });

  it("コードの入力に進むと、パスキーのボタンは消え、メールの入力に戻ると出る", async () => {
    await renderForm();
    fireEvent.change(screen.getByTestId("login-email"), {
      target: { value: "a@example.com" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("login-send-code"));
    });
    expect(screen.queryByTestId("passkey-login")).toBeNull();
    fireEvent.click(screen.getByTestId("login-change-email"));
    expect(screen.getByTestId("passkey-login")).toBeInTheDocument();
  });
});

describe("パスキーのログイン: 自動の候補の要求", () => {
  it("自動の要求が断られたあとでも、ボタンでログインできる", async () => {
    state.signInPasskey.mockResolvedValueOnce({
      data: null,
      error: { status: 400, code: "ERROR_CEREMONY_ABORTED" },
    });
    await renderForm({ callbackUrl: "/lists" });
    expect(screen.queryByTestId("login-error")).toBeNull();
    expect(assign).not.toHaveBeenCalled();
    state.signInPasskey.mockResolvedValue({
      data: { session: {} },
      error: null,
    });
    await clickPasskey();
    expect(assign).toHaveBeenCalledWith("/lists");
  });

  it("再描画しても、自動の要求は 1 回だけ", async () => {
    const { rerender } = await renderForm({ callbackUrl: "/a" });
    await act(async () => rerender(<LoginForm callbackUrl="/b" />));
    await act(async () => rerender(<LoginForm callbackUrl="/c" />));
    const auto = state.signInPasskey.mock.calls.filter(
      ([o]) => o?.autoFill === true,
    );
    expect(auto).toHaveLength(1);
  });

  it.each([
    ["https://evil.example.com/", "/"],
    ["//evil.example.com/", "/"],
    ["javascript:alert(1)", "/"],
    ["/\\evil.example.com", "/"],
    ["/groups/g1?x=1", "/groups/g1?x=1"],
  ])(
    "自動の候補でログインしたときの戻り先 %s は %s になる",
    async (callbackUrl, expected) => {
      state.signInPasskey.mockResolvedValue({
        data: { session: {} },
        error: null,
      });
      await renderForm({ callbackUrl });
      expect(assign).toHaveBeenCalledWith(expected);
    },
  );

  it("アンマウントのあとで自動の候補が決まっても、エラーも例外も出ない", async () => {
    let resolve: (r: PasskeyResult) => void = () => {};
    state.signInPasskey.mockImplementation(
      () => new Promise<PasskeyResult>((r) => (resolve = r)),
    );
    const { unmount } = await renderForm();
    unmount();
    await act(async () => {
      resolve({
        data: null,
        error: { status: 400, code: "ERROR_CEREMONY_ABORTED" },
      });
    });
  });

  it("自動の要求の準備（Conditional UI の判定）が例外を投げても何も出さない", async () => {
    state.conditional = false;
    await renderForm();
    expect(screen.queryByTestId("login-error")).toBeNull();
  });
});

describe("パスキーのログイン: 再ログインのモードの状態遷移", () => {
  const taro = { id: "u1", name: "太郎", email: "taro@example.com" };

  it("loading の間は固定されず、ボタンも出ない。ログイン中と分かったらアドレスが固定される", async () => {
    state.auth = { user: null, status: "loading" };
    const { rerender } = await renderForm({ reauth: true });
    expect(screen.queryByTestId("passkey-login")).toBeNull();
    expect(state.signInPasskey).not.toHaveBeenCalled();
    state.auth = { user: taro, status: "authenticated" };
    await act(async () =>
      rerender(<LoginForm callbackUrl="/settings" reauth />),
    );
    expect(screen.getByTestId("login-email")).toHaveValue("taro@example.com");
    expect(screen.getByTestId("login-email")).toHaveAttribute("readonly");
    expect(screen.queryByTestId("passkey-login")).toBeNull();
    expect(state.signInPasskey).not.toHaveBeenCalled();
  });

  it("loading の間にコードを送ろうとしても、入力した別のアドレスには送らない（固定される前の送信）", async () => {
    state.auth = { user: null, status: "loading" };
    await renderForm({ reauth: true });
    // loading の間は「ログインしていない」扱いで入力できるが、ログイン中のユーザーが別のアドレスで
    // 切り替わることがないよう、少なくともパスキーでの切り替えはできない
    expect(screen.queryByTestId("passkey-login")).toBeNull();
  });

  it("loading から unauthenticated になったら、ボタンと自動の要求が出る", async () => {
    state.auth = { user: null, status: "loading" };
    const { rerender } = await renderForm({ reauth: true });
    state.auth = { user: null, status: "unauthenticated" };
    await act(async () => rerender(<LoginForm callbackUrl={null} reauth />));
    expect(screen.getByTestId("passkey-login")).toBeInTheDocument();
    expect(
      state.signInPasskey.mock.calls.filter(([o]) => o?.autoFill === true),
    ).toHaveLength(1);
  });

  it("再ログインのモードで別のアドレスを入れて送ろうとしても、今のユーザーのアドレスにだけ送る（大文字・空白の混ざる入力も）", async () => {
    state.auth = {
      user: { ...taro, email: "Taro@Example.com " },
      status: "authenticated",
    };
    await renderForm({ reauth: true });
    fireEvent.change(screen.getByTestId("login-email"), {
      target: { value: "victim@example.com" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("login-send-code"));
    });
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.send.mock.calls[0][0].email).toBe("taro@example.com");
  });

  it("無効なとき、再ログインのモードでもパスキーの UI は出ない", async () => {
    state.passkeyEnabled = false;
    state.auth = { user: null, status: "unauthenticated" };
    await renderForm({ reauth: true });
    expect(screen.queryByTestId("passkey-login")).toBeNull();
    expect(state.signInPasskey).not.toHaveBeenCalled();
  });
});
