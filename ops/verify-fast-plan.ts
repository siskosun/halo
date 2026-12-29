// Cheap checks always run. Select only relevant integration checks for the
// working tree (including staged, deleted and untracked files) or a named area.
export type Suite = {
  readonly scripts: readonly string[];
  readonly browser: boolean;
};

export const baseSteps = [
  "typecheck",
  "test:fast-plan",
  "test:p0:unit",
] as const;

// check includes test:fast-plan and starts the browser sandbox.
export const ciSteps = ["typecheck", "build", "check", "test:p0:unit"] as const;

export const suites = {
  unit: { scripts: [], browser: false },
  xc: { scripts: ["test:xc"], browser: true },
  clients: { scripts: ["test:clients"], browser: true },
  cards: { scripts: ["test:cards"], browser: false },
  web: {
    scripts: [
      "test:human-ui",
      "test:grant-ui",
      "test:human-touchpoints",
      "test:ia-nav",
      "test:ui-layout",
    ],
    browser: true,
  },
  session: {
    scripts: [
      "test:session-dedup",
      "test:retry-idempotency",
      "test:connection-reauth",
      "test:usage-health",
    ],
    browser: true,
  },
  collab: {
    scripts: [
      "test:assistance",
      "test:paired-events",
      "test:direct-help",
      "test:model-identity",
      "test:direct-collab",
      "test:draft-gate",
      "test:direct-unbound",
      "test:direct-guard",
    ],
    browser: true,
  },
  oauth: { scripts: ["test:oauth"], browser: true },
  directory: { scripts: ["test:directory"], browser: true },
  discovery: { scripts: ["test:discovery"], browser: true },
  search: { scripts: ["test:search"], browser: true },
  traffic: { scripts: ["test:traffic"], browser: true },
  governance: { scripts: ["test:governance"], browser: true },
  review: { scripts: ["test:review"], browser: true },
  eligibility: {
    scripts: ["test:p0:batch1", "test:eligibility"],
    browser: true,
  },
  lifecycle: { scripts: ["test:lifecycle"], browser: true },
  webState: { scripts: ["test:web-state"], browser: true },
} as const satisfies Record<string, Suite>;

export type Area = keyof typeof suites;

function isArea(value: string): value is Area {
  return Object.hasOwn(suites, value);
}

export function areasFor(paths: readonly string[]): Area[] {
  const areas = new Set<Area>();
  for (const path of paths) {
    if (
      /^(?:ops\/verify-fast(?:-plan)?|tests\/verify-fast-plan)\.ts$/.test(path)
    ) {
      areas.add("clients");
      areas.add("cards");
    }
    const shared =
      /^(packages\/(domain\/(model|service)|contracts\/actions|db\/store)|apps\/server\/http|tests\/sandbox)\.ts$/.test(
        path,
      ) || path === "package.json";
    const projection = path === "packages/db/projection.ts";
    if (
      shared ||
      projection ||
      /^(packages\/domain\/(knowledge|metrics|answer-scope|reuse|pages|governance|review|community-map|records|fit|access|community)|tests\/(eligibility|p0-batch1|light-sharing|governance-review))\.ts$/.test(
        path,
      )
    )
      areas.add("eligibility");
    if (
      shared ||
      projection ||
      /^(apps\/worker\/|packages\/(domain\/(assistance|board|routing|community|traffic)|contracts\/collaboration)\.ts$|tests\/(lifecycle|direct-help|directory-sync)\.ts$)/.test(
        path,
      )
    )
      areas.add("lifecycle");
    if (
      shared ||
      /^(apps\/web\/.*\.tsx?$|tests\/(web-state|retry-idempotency)\.ts$)/.test(
        path,
      )
    )
      areas.add("webState");
    const companionTest = /^tests\/companion-(fixture|ledger)\.ts$/.test(path);
    if (
      path.startsWith("apps/companion/") ||
      path === "tests/clients.ts" ||
      companionTest
    )
      areas.add("clients");
    // xc-companion imports the offline ledger regression.
    if (
      companionTest ||
      /^apps\/companion\/(client|ledger|storage)\.ts$/.test(path)
    )
      areas.add("xc");
    if (
      /^(?:tests\/xc-|ops\/(?:xc-|observe\.ts|metrics\.ts|backup\.ts)|packages\/domain\/(?:conditions|coverage|answer-scope|reuse|fit)\.ts|migrations\/\d+_usage_gate\.sql$)/.test(
        path,
      )
    )
      areas.add("xc");
    if (
      /^apps\/web\/|^vite\.config\.|^tests\/(human-ui|grant-ui|human-touchpoints|ia-pref-nav|ui-layout-nav)\./.test(
        path,
      )
    )
      areas.add("web");
    if (
      /^(packages\/db\/|packages\/domain\/(records|model|service|community|knowledge|access|review|traffic|commons)\.ts|tests\/card-projection|migrations\/)/.test(
        path,
      )
    ) {
      areas.add("cards");
      if (path.startsWith("migrations/")) areas.add("session");
    }
    if (
      /^(packages\/adapters\/(identity|oauth-broker)\.ts|packages\/db\/store\.ts|apps\/server\/(http|mcp)\.ts|apps\/web\/(client\.ts|main\.tsx)|tests\/(session-and-dedup|retry-idempotency|connection-reauth)\.ts)$/.test(
        path,
      )
    )
      areas.add("session");
    if (path === "packages/domain/session.ts") areas.add("session");
    if (/^(ops\/health\.ts|tests\/checkout-usage-health\.ts)$/.test(path))
      areas.add("session");
    if (path === "packages/domain/model.ts") areas.add("session");
    if (path === "packages/domain/service.ts") areas.add("session");
    if (
      /^(packages\/domain\/(assistance|routing|board|community-map)\.ts|packages\/contracts\/(collaboration|model-families)\.ts|packages\/adapters\/feishu\.ts|apps\/companion\/policy\.ts|apps\/server\/mcp\.ts|ops\/rollback-direct-help\.ts|tests\/(assistance|paired-events|direct-help|direct-guard|direct-collab-profile|direct-unbound-flow|draft-gate-reason|model-identity)\.ts)$/.test(
        path,
      )
    )
      areas.add("collab");
    if (
      /^(packages\/adapters\/(oauth|legacy-public)|apps\/server\/http|tests\/oauth)/.test(
        path,
      )
    )
      areas.add("oauth");
    if (
      /^(packages\/adapters\/identity|packages\/domain\/directory-status|apps\/worker\/main|tests\/directory-sync)/.test(
        path,
      )
    )
      areas.add("directory");
    if (
      /\/(discovery|bitan-status|legacy-public-read|release)\.ts$|^skills\/bitan\//.test(
        path,
      )
    )
      areas.add("discovery");
    if (/\/(chinese|search-guards)\.ts$/.test(path)) areas.add("search");
    if (/\/traffic\.ts$/.test(path)) areas.add("traffic");
    if (path === "tests/governance.ts") areas.add("governance");
    else if (/\/(governance-review|governance)\.ts$/.test(path))
      areas.add("review");
    if (/^packages\/domain\/review\.ts$/.test(path)) areas.add("review");
    if (/^packages\/contracts\//.test(path)) {
      areas.add("cards");
      areas.add("web");
    }
  }
  return (Object.keys(suites) as Area[]).filter((area) => areas.has(area));
}

// 共用数据库与浏览器实例的回归按固定顺序串行执行；任何浏览器回归前先构建。
export function stepsForAreas(areas: readonly string[], ci = false): string[] {
  const selected = new Set<Area>();
  for (const area of areas) {
    if (!isArea(area))
      throw new Error("可选模块 " + Object.keys(suites).join("、"));
    selected.add(area);
  }
  const steps = new Set<string>(ci ? ciSteps : baseSteps);
  for (const area of selected)
    if (suites[area].browser) {
      steps.add("build");
      break;
    }
  for (const area of Object.keys(suites) as Area[]) {
    if (!selected.has(area)) continue;
    for (const script of suites[area].scripts) steps.add(script);
  }
  return [...steps];
}

export type Plan = {
  readonly preview: boolean;
  readonly areas: Area[];
  readonly steps: string[];
};

export function planFor(
  args: readonly string[],
  changedPaths: () => readonly string[],
): Plan {
  const preview = args.includes("--plan");
  const requested = args.filter((arg) => arg !== "--plan" && arg !== "--ci");
  for (const area of requested) {
    if (!isArea(area))
      throw new Error("可选模块 " + Object.keys(suites).join("、"));
  }
  const areas = requested.length
    ? (Object.keys(suites) as Area[]).filter((area) => requested.includes(area))
    : areasFor(changedPaths());
  return { preview, areas, steps: stepsForAreas(areas, args.includes("--ci")) };
}
