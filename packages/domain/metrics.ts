export type MetricUnit = "ratio" | "percent" | "pp" | "count" | "currency";
export type MetricAgg =
  | "count_distinct"
  | "count"
  | "sum"
  | "avg"
  | "min"
  | "max"
  | "none";

export type MetricRoleRule = {
  role: string;
  allowedAggregations: MetricAgg[];
  allowLiteral?: boolean;
  dedupKey?: string;
  filterDimensions?: string[];
};

export type MetricCatalogEntry = {
  id: string;
  metricId: string;
  version: string;
  unit: MetricUnit;
  formula: string;
  requiredRoles: MetricRoleRule[];
  requiredWindowDays?: number;
  deprecated?: boolean;
  reason: string;
  at: number;
  by: string;
};

export type MetricInputRole = {
  role: string;
  aggregation: MetricAgg;
  dedupKey?: string;
  filters?: Record<string, string>;
  isLiteral?: boolean;
};

export type MetricContractInput = {
  metricRef?: string;
  unit?: MetricUnit;
  formula?: string;
  inputs?: MetricInputRole[];
  window?: {
    start?: number;
    end?: number;
    mature: boolean;
    observedDays?: number;
  };
  population?: {
    groups?: string[];
    sumAttempted?: boolean;
    overlapKnown?: boolean;
    disjoint?: boolean;
    intersectionSize?: number;
  };
};

export type ContractStatus =
  | "undeclared"
  | "unknown_version"
  | "catalog_default_unconfirmed"
  | "consistent"
  | "conflict";

export type ContractIssue = {
  code: string;
  message: string;
  expected?: string;
  actual?: string;
};

export type ContractCheckResult = {
  status: ContractStatus;
  mode: "shadow" | "strict";
  metricRef?: string;
  catalogVersion?: string;
  declaredUnit?: MetricUnit;
  approvedUnit?: MetricUnit;
  filledFromCatalog?: ("unit" | "formula")[];
  issues: ContractIssue[];
};

// Whitelist binary metric expressions only; never evaluate arbitrary strings.
const FORMULA_RE =
  /^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*([/+-])\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*$/;

export function parseBinaryFormula(
  formula: string,
): { left: string; op: "/" | "+" | "-"; right: string; normalized: string } | null {
  const m = FORMULA_RE.exec(formula);
  if (!m) return null;
  const [, left, op, right] = m;
  return {
    left,
    op: op as "/" | "+" | "-",
    right,
    normalized: `${left} ${op} ${right}`,
  };
}

export function evaluateMetricContract(
  contract: MetricContractInput | undefined,
  catalog: Record<string, MetricCatalogEntry> | undefined,
  mode: "shadow" | "strict" = "shadow",
): ContractCheckResult {
  const issues: ContractIssue[] = [];

  // Population and window checks can be evaluated even without a catalog entry,
  // so impossible sums or unmature windows are never silently treated as valid.
  const checkWindowAndPopulation = (requiredDays?: number) => {
    if (contract?.window) {
      if (contract.window.mature === false) {
        issues.push({
          code: "window_unmature",
          message: "观察窗口尚未成熟，禁止按成熟口径直接结案",
        });
      } else if (
        requiredDays !== undefined &&
        contract.window.observedDays !== undefined &&
        contract.window.observedDays < requiredDays
      ) {
        issues.push({
          code: "window_unmature",
          message: `观察天数 ${contract.window.observedDays} 小于口径要求 ${requiredDays} 天`,
          expected: String(requiredDays),
          actual: String(contract.window.observedDays),
        });
      }
    }
    if (contract?.population?.sumAttempted) {
      const pop = contract.population;
      const canCompute =
        pop.disjoint === true ||
        (pop.overlapKnown === true &&
          typeof pop.intersectionSize === "number" &&
          Number.isFinite(pop.intersectionSize) &&
          pop.intersectionSize >= 0);
      if (!canCompute) {
        issues.push({
          code: "unknown_overlap",
          message: "两组人群交集未知，禁止直接将人数相加",
        });
      }
    }
  };

  if (!contract || !contract.metricRef) {
    checkWindowAndPopulation();
    return {
      status: issues.length ? "conflict" : "undeclared",
      mode,
      declaredUnit: contract?.unit,
      issues: issues.length
        ? issues
        : [
            {
              code: "undeclared_metric",
              message: "未声明权威指标版本，不计为指标契约通过",
            },
          ],
    };
  }

  const ref = contract.metricRef;
  const entry = catalog?.[ref];
  if (!entry) {
    checkWindowAndPopulation();
    issues.push({
      code: "unknown_version",
      message: `指标目录中未登记 ${ref}，禁止猜测口径`,
      actual: ref,
    });
    return {
      status: "unknown_version",
      mode,
      metricRef: ref,
      declaredUnit: contract.unit,
      issues,
    };
  }

  if (entry.deprecated) {
    issues.push({
      code: "deprecated_version",
      message: `指标口径 ${entry.id} 已废弃，请改用新版本`,
      expected: "active",
      actual: "deprecated",
    });
  }

  const filledFromCatalog: ("unit" | "formula")[] = [];

  if (contract.unit === undefined) {
    filledFromCatalog.push("unit");
  } else if (contract.unit !== entry.unit) {
    issues.push({
      code: "unit_mismatch",
      message: `单位不符：声明 ${contract.unit}，口径要求 ${entry.unit}`,
      expected: entry.unit,
      actual: contract.unit,
    });
  }

  const approvedParsed = parseBinaryFormula(entry.formula);
  if (contract.formula === undefined) {
    filledFromCatalog.push("formula");
  } else {
    const parsed = parseBinaryFormula(contract.formula);
    if (!parsed) {
      issues.push({
        code: "formula_invalid",
        message: "公式超出白名单语法，拒绝执行或放行",
        expected: entry.formula,
        actual: contract.formula,
      });
    } else if (
      approvedParsed &&
      parsed.normalized !== approvedParsed.normalized
    ) {
      issues.push({
        code: "formula_mismatch",
        message: `公式方向或项不符：声明 ${parsed.normalized}，口径要求 ${approvedParsed.normalized}`,
        expected: approvedParsed.normalized,
        actual: parsed.normalized,
      });
    }
  }

  // Validate required roles, aggregations, dedup keys, literals, and cross-input filter alignment.
  const inputs = contract.inputs ?? [];
  const byRole = new Map<string, MetricInputRole>();
  for (const inp of inputs) {
    if (byRole.has(inp.role)) {
      issues.push({
        code: "duplicate_role",
        message: `输入角色重复声明：${inp.role}`,
        actual: inp.role,
      });
    }
    byRole.set(inp.role, inp);
  }

  const expectedRoles = entry.requiredRoles.map((r) => r.role).sort();
  const actualRoles = [...byRole.keys()].sort();
  if (
    expectedRoles.length !== actualRoles.length ||
    expectedRoles.some((r, i) => r !== actualRoles[i])
  ) {
    issues.push({
      code: "missing_role",
      message: `输入角色与口径不匹配：声明 [${actualRoles.join(", ")}]，要求 [${expectedRoles.join(", ")}]`,
      expected: expectedRoles.join(","),
      actual: actualRoles.join(","),
    });
  }

  const filterValues = new Map<string, Set<string>>();
  for (const rule of entry.requiredRoles) {
    const inp = byRole.get(rule.role);
    if (!inp) continue;
    if (inp.isLiteral && !rule.allowLiteral) {
      issues.push({
        code: "literal_disallowed",
        message: `输入角色 ${rule.role} 禁止使用常量替代`,
        actual: rule.role,
      });
    }
    if (!rule.allowedAggregations.includes(inp.aggregation)) {
      issues.push({
        code: "aggregation_mismatch",
        message: `输入角色 ${rule.role} 聚合方式 ${inp.aggregation} 不在允许列表 [${rule.allowedAggregations.join(", ")}]`,
        expected: rule.allowedAggregations.join(","),
        actual: inp.aggregation,
      });
    }
    if (rule.dedupKey && inp.dedupKey !== rule.dedupKey) {
      issues.push({
        code: "dedup_key_mismatch",
        message: `输入角色 ${rule.role} 去重键不符：声明 ${inp.dedupKey ?? "未填"}，要求 ${rule.dedupKey}`,
        expected: rule.dedupKey,
        actual: inp.dedupKey ?? "",
      });
    }
    for (const [dim, val] of Object.entries(inp.filters ?? {})) {
      if (!filterValues.has(dim)) filterValues.set(dim, new Set());
      filterValues.get(dim)!.add(val);
    }
  }

  // Ensure shared filter dimensions align across all inputs that specify them (or across all required inputs when declared).
  const dimsToCheck = new Set<string>([
    ...filterValues.keys(),
    ...entry.requiredRoles.flatMap((r) => r.filterDimensions ?? []),
  ]);
  for (const dim of dimsToCheck) {
    const seen = new Set<string>();
    let missingOnSome = false;
    for (const rule of entry.requiredRoles) {
      const inp = byRole.get(rule.role);
      if (!inp) continue;
      if (inp.filters && Object.hasOwn(inp.filters, dim)) {
        seen.add(inp.filters[dim]);
      } else if (filterValues.has(dim)) {
        missingOnSome = true;
      }
    }
    if (seen.size > 1 || (missingOnSome && seen.size > 0)) {
      issues.push({
        code: "filter_misaligned",
        message: `跨输入过滤维度 ${dim} 未对齐`,
        actual: [...seen].join(" / "),
      });
    }
  }

  checkWindowAndPopulation(entry.requiredWindowDays);

  if (issues.length) {
    return {
      status: "conflict",
      mode,
      metricRef: entry.id,
      catalogVersion: entry.version,
      declaredUnit: contract.unit,
      approvedUnit: entry.unit,
      filledFromCatalog: filledFromCatalog.length
        ? filledFromCatalog
        : undefined,
      issues,
    };
  }

  if (filledFromCatalog.length) {
    return {
      status: "catalog_default_unconfirmed",
      mode,
      metricRef: entry.id,
      catalogVersion: entry.version,
      declaredUnit: contract.unit,
      approvedUnit: entry.unit,
      filledFromCatalog,
      issues: [
        {
          code: "catalog_default_unconfirmed",
          message: `作者未显式声明 ${filledFromCatalog.join("、")}，仅附注目录 ${entry.id} 约束待确认，不可视作原件实填`,
        },
      ],
    };
  }

  return {
    status: "consistent",
    mode,
    metricRef: entry.id,
    catalogVersion: entry.version,
    declaredUnit: contract.unit,
    approvedUnit: entry.unit,
    issues: [],
  };
}
