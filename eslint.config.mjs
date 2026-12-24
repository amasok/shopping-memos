import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// zod は src/shared/schemas/z.ts（JIT を止めたラッパー）経由で使う。
// 直接 import すると、クライアントで CSP の script-src eval 違反になる（#71）
const zodPaths = [
  {
    name: "zod",
    message: 'zod は "@/shared/schemas/z" から import してください（CSP の eval 違反を防ぐ。#71）',
  },
];
const sharedPatterns = [
  {
    group: ["zod/*"],
    message: 'zod は "@/shared/schemas/z" から import してください（CSP の eval 違反を防ぐ。#71）',
  },
  // 所有スコープの型と判定の import の経路は 1 つにする（#101・#151・#179）。
  // 古い経路（catalog の ownership、sync の entityAccess、shopping の catalogItemScope）は再エクスポートをやめた
  {
    group: [
      "**/services/ownership",
      "**/infrastructure/entityAccess",
      "**/services/catalogItemScope",
      // 同じフォルダからの相対 import（./ownership など）
      "./ownership",
      "./entityAccess",
      "./catalogItemScope",
    ],
    importNames: ["isSameScope", "canAccessScope", "scopeCondition", "DbExecutor", "OwnerScope"],
    message:
      '所有スコープの型と純粋な判定（OwnerScope・isSameScope）は "@/shared/domain/ownerScope"、DB を使う判定は "@/infrastructure/db/ownership" から import してください（#101・#151・#179）',
  },
  // 純粋な判定は共有カーネルに移した。ownership.ts は再エクスポートしない（#179）
  {
    group: ["@/infrastructure/db/ownership", "**/db/ownership", "../ownership"],
    importNames: ["isSameScope", "OwnerScope"],
    message: 'OwnerScope・isSameScope は "@/shared/domain/ownerScope" から import してください（#179）',
  },
];

// 単体・実 DB のテストは、決まった時間だけ待たない（遅い機械では足りず、速い機械では無駄になる。#386）
const FIXED_WAIT_MESSAGE =
  "時間ではなく出来事を待ってください（ロック待ちは src/test/dbRace.ts の waitUntilBlocked、「起きないこと」は src/test/settle.ts、ほかは vi.waitFor か、その処理の Promise。#386）。どうしても要るときは、理由を書いて行ごとに外します";
const fixedWaits = [
  'Identifier[name="setTimeout"]',
  'Identifier[name="setInterval"]',
  'ImportDeclaration[source.value=/^(node:)?timers/]',
  'ImportExpression[source.value=/^(node:)?timers/]',
  "Literal[value=/pg_sleep/i]",
  "TemplateElement[value.raw=/pg_sleep/i]",
];

// === 層の向き（#388）。domain ← application ← infrastructure・tRPC、画面 → 端末側のコード ===
// 上の no-restricted-imports とは別のルール（@typescript-eslint/…）で書く。同じルールを後のブロックで書くと、
// 前のものを置き換えてしまうため。下の layerRule のブロックも、対象のファイルが重ならないように分ける
const uiImports = {
  group: ["@/app/**", "@/components/**", "@/contexts/**", "@/hooks/**"],
  message: "画面のコード（app・components・contexts・hooks）は、画面の外から import しないでください（#388）",
};
const serverImports = {
  group: [
    "server-only",
    "node:*",
    "drizzle-orm",
    "drizzle-orm/**",
    "postgres",
    "@upstash/**",
    "@trpc/server",
    "@trpc/server/**",
    "@/app/api/**",
    "@/infrastructure/auth/*",
    "!@/infrastructure/auth/client",
    "@/infrastructure/crypto/**",
    "@/infrastructure/db/**",
    "@/infrastructure/env/**",
    "@/infrastructure/logging/**",
    "@/infrastructure/rate-limit/**",
    "@/infrastructure/redis/**",
    "@/infrastructure/trpc/*",
    "!@/infrastructure/trpc/client",
    "!@/infrastructure/trpc/provider",
    "**/application/services/**",
    "../services/**", // application/client からの相対 import
    "**/infrastructure/repositories/**",
    "**/infrastructure/**/Drizzle*",
  ],
  // 型だけなら、ビルドで消える（AppRouter など）
  allowTypeImports: true,
  message: "端末で動くコードから、サーバーだけのコードを import しないでください。型だけなら import type にします（#388）",
};
const domainImports = {
  group: ["react", "react/**", "react-dom", "react-dom/**", "next", "next/**", "@tanstack/**", "@trpc/**", "@/lib/**", "**/application/**"],
  message: "domain から、React・Next.js・tRPC・lib・application を import しないでください（#388）",
};
const testFiles = ["**/__tests__/**", "**/*.test.{ts,tsx}"];
const clientSide = ["src/lib/**", "src/infrastructure/{local,sync}/**", "src/modules/*/application/client/**"];
const layerRule = (files, ignores, patterns) => ({
  files,
  ignores: [...testFiles, ...ignores],
  rules: { "@typescript-eslint/no-restricted-imports": ["error", { patterns }] },
});
const layerRules = [
  layerRule(["src/modules/*/domain/**"], [], [uiImports, domainImports]),
  layerRule(["src/{components,contexts,hooks}/**"], [], [serverImports]),
  layerRule(clientSide, [], [uiImports, serverImports]),
  layerRule(["src/{infrastructure,modules,shared}/**"], ["src/modules/*/domain/**", ...clientSide], [uiImports]),
];

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  ...layerRules,
  {
    rules: {
      "no-restricted-imports": ["error", { paths: zodPaths, patterns: sharedPatterns }],
    },
  },
  // E2E は、決まった時間や通信が静まるのを待たず、出来事を待つ（#386。書き方は testing-patterns スキルの「E2Eテスト」）
  {
    files: ["e2e/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...[
          'Identifier[name="waitForTimeout"]',
          'Literal[value="networkidle"]',
          'NewExpression[callee.name="Promise"] Identifier[name="setTimeout"]',
          'ImportDeclaration[source.value=/^(node:)?timers/]',
        ].map((selector) => ({
          selector,
          message:
            "時間ではなく出来事（要素・応答・端末の DB の状態）を待ってください。アプリのタイマーは page.clock で進めます（#386）。どうしても要るときは、理由を書いて行ごとに外します",
        })),
      ],
    },
  },
  // domain は純粋に保つ: Drizzle・Dexie・tRPC・infrastructure を import しない（#179。design-doc 8 の方針 2）。
  // 既存の違反（domain/repositories の DbExecutor。design-doc 7.4）は (4) で直すまで対象から外す。
  // flat config では後のブロックの同じルールが前のものを置き換えるので、共通の制限もここで繰り返す
  {
    files: ["src/modules/*/domain/**/*.{ts,tsx}"],
    ignores: ["src/modules/*/domain/repositories/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: zodPaths,
          patterns: [
            ...sharedPatterns,
            {
              group: ["drizzle-orm", "drizzle-orm/*", "dexie", "dexie-react-hooks", "@trpc/*", "@/infrastructure/*", "**/infrastructure/**"],
              message:
                "domain から Drizzle・Dexie・tRPC・infrastructure を import しないでください。業務規則は純粋関数にし、I/O は application / infrastructure に置きます（#179）",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": ["error", ...fixedWaits.map((selector) => ({ selector, message: FIXED_WAIT_MESSAGE }))],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Coverage reports:
    "coverage/**",
  ]),
]);

export default eslintConfig;
