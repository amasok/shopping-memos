import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * フェードインの CSS を、解析の取り違えがないように別の見方で壊しにいく（#295）。
 * 全体をなぞる字句解析で、@media の入れ子を深さつきで平らにして規則を取り出す
 */
const raw = readFileSync(
  path.resolve(import.meta.dirname, "../globals.css"),
  "utf8",
);
const css = raw.replace(/\/\*[\s\S]*?\*\//g, "");

interface Rule {
  media: string[]; // 外側の @media など
  selector: string;
  body: string;
}

function parseRules(src: string): Rule[] {
  const rules: Rule[] = [];
  const stack: { header: string; start: number; hasChild: boolean }[] = [];
  let last = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "{") {
      const header = src.slice(last, i).split(";").pop()!.trim();
      if (stack.length) stack[stack.length - 1].hasChild = true;
      stack.push({ header, start: i + 1, hasChild: false });
      last = i + 1;
    } else if (c === "}") {
      const top = stack.pop()!;
      if (!top.hasChild && !top.header.startsWith("@")) {
        rules.push({
          media: stack.map((s) => s.header),
          selector: top.header,
          body: src.slice(top.start, i),
        });
      }
      last = i + 1;
    }
  }
  return rules;
}

const rules = parseRules(css);
// main の直下の子のうち header 以外にだけ付ける（ヘッダーは動かさない）
const FADE_SELECTOR = ".animate-app-fade-in > :not(header)";
const fadeRules = rules.filter((r) =>
  r.selector.split(",").some((s) => s.trim() === FADE_SELECTOR),
);
const reduce = (r: Rule) =>
  r.media.some((m) => /prefers-reduced-motion\s*:\s*reduce/.test(m));
const base = fadeRules.filter((r) => r.media.length === 0);
const inReduce = fadeRules.filter(reduce);

describe("app-fade-in の CSS（別の解析）", () => {
  it("ふだんの指定が 1 つ、reduce の上書きが 1 つ、それ以外の @media の指定はない", () => {
    expect(base).toHaveLength(1);
    expect(inReduce).toHaveLength(1);
    expect(fadeRules).toHaveLength(2);
  });

  it("reduce の上書きはふだんの指定より後ろ（同じ強さなので順番で勝つ）", () => {
    expect(fadeRules.indexOf(inReduce[0])).toBeGreaterThan(
      fadeRules.indexOf(base[0]),
    );
  });

  it("ふだんの指定は animation 1 つだけで、app-fade-in を 200ms 以下・fill-mode なしで使う", () => {
    const decls = base[0].body
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(decls).toHaveLength(1);
    const [prop, ...rest] = decls[0].split(":");
    expect(prop.trim()).toBe("animation");
    const value = rest.join(":").trim();
    expect(value).toMatch(/^app-fade-in\b/);
    const ms = value.match(/(\d*\.?\d+)(ms|s)\b/);
    expect(ms).not.toBeNull();
    const msValue = ms![2] === "s" ? Number(ms![1]) * 1000 : Number(ms![1]);
    expect(msValue).toBeGreaterThan(0);
    expect(msValue).toBeLessThanOrEqual(200);
    expect(value).not.toMatch(/\b(forwards|backwards|both|infinite)\b/);
    expect(value).not.toMatch(/\bdelay\b/);
  });

  it("reduce の上書きは animation: none だけ（!important も別の指定もない）", () => {
    const decls = inReduce[0].body
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(decls).toEqual(["animation: none"]);
  });

  it("animation-fill-mode / animation-duration / animation-iteration-count を、どこでも .animate-app-fade-in や全体の指定で上書きしていない", () => {
    for (const r of rules) {
      const targetsAll = r.selector
        .split(",")
        .some((s) =>
          /^(\*|html|body|main|\.animate-app-fade-in)$/.test(s.trim()) ||
            s.trim() === FADE_SELECTOR,
        );
      if (!targetsAll) continue;
      expect(r.body, r.selector).not.toMatch(
        /animation-(fill-mode|iteration-count|delay|direction|play-state)/,
      );
      if (r.selector.trim() !== FADE_SELECTOR)
        expect(r.body, r.selector).not.toMatch(
          /(^|[;\s])animation(-name|-duration)?\s*:/,
        );
    }
  });

  it("@keyframes app-fade-in は 1 つで、from / to の opacity だけ（0 → 1）", () => {
    const defs = css.match(/@keyframes\s+app-fade-in\b/g) ?? [];
    expect(defs).toHaveLength(1);
    const kf = rules.filter(
      (r) =>
        r.selector === "from" ||
        r.selector === "to" ||
        /^\d+%$/.test(r.selector),
    );
    const fade = kf.filter((r) =>
      r.media.some((m) => /@keyframes\s+app-fade-in/.test(m)),
    );
    expect(fade.map((r) => r.selector).sort()).toEqual(["from", "to"]);
    for (const r of fade) {
      const props = r.body
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      expect(props).toHaveLength(1);
      expect(props[0]).toMatch(/^opacity\s*:\s*[01]$/);
    }
    expect(fade.find((r) => r.selector === "from")!.body).toMatch(
      /opacity\s*:\s*0/,
    );
    expect(fade.find((r) => r.selector === "to")!.body).toMatch(
      /opacity\s*:\s*1/,
    );
  });

  it("globals.css の別の場所で app-fade-in を animation に使っていない", () => {
    const users = rules.filter((r) => /animation[^;]*app-fade-in/.test(r.body));
    expect(
      users.every((r) => r.selector.trim() === FADE_SELECTOR),
    ).toBe(true);
  });
});

describe("animate-app-fade-in の使われ方", () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name === "__tests__" || name === "node_modules") continue;
        walk(p, out);
      } else if (/\.tsx?$/.test(name)) out.push(p);
    }
    return out;
  }

  it("使うのは AppLayout の main だけ（下のナビ・固定の部品・ページには付けない）", () => {
    const srcRoot = path.resolve(import.meta.dirname, "../..");
    const users = walk(srcRoot).filter((f) =>
      readFileSync(f, "utf8").includes("animate-app-fade-in"),
    );
    expect(users.map((f) => path.relative(srcRoot, f))).toEqual([
      path.join("components", "layouts", "AppLayout.tsx"),
    ]);
  });
});
