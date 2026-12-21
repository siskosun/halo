import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import {
  domSelectionToRawUtf8Range,
  sha256Bytes,
  summarizeVoucherStatus,
  utf16ToUtf8Range,
  utf8ToUtf16Range,
  verifyVoucher,
} from "../packages/domain/vouchers.ts";
import {
  evaluateMetricContract,
  type MetricCatalogEntry,
} from "../packages/domain/metrics.ts";
import {
  diffText,
  reconstructSides,
  splitGraphemes,
} from "../packages/domain/diff.ts";
import {
  intervalsOverlap,
  traverseBounded,
  type GraphEdge,
} from "../packages/domain/patrol.ts";

const results: { id: string; name: string; passed: boolean; ms: number }[] = [];
function run(id: string, name: string, fn: () => void) {
  const start = performance.now();
  fn();
  const ms = Math.round((performance.now() - start) * 100) / 100;
  results.push({ id, name, passed: true, ms });
  console.log(id, "OK", name, `(${ms}ms)`);
}

const catalog: Record<string, MetricCatalogEntry> = {
  "demo.d1@v1": {
    id: "demo.d1@v1",
    metricId: "demo.d1",
    version: "v1",
    unit: "ratio",
    formula: "back / total",
    requiredRoles: [
      {
        role: "back",
        allowedAggregations: ["count_distinct"],
        dedupKey: "user_id",
        filterDimensions: ["app"],
      },
      {
        role: "total",
        allowedAggregations: ["count_distinct"],
        dedupKey: "user_id",
        filterDimensions: ["app"],
      },
    ],
    requiredWindowDays: 7,
    reason: "测试基线口径",
    at: 1,
    by: "lead",
  },
};

const now = Date.now();

run("OPT-001", "中文、emoji、CRLF/LF 字节往返与字素边界守卫", () => {
  const sample = "新客🌟留存";
  // 码点 3、UTF-16 4、UTF-8 字节 10
  const bytes = utf16ToUtf8Range(sample, 4, 5);
  assert.deepEqual(bytes, { start: 10, end: 13 });
  const back = utf8ToUtf16Range(sample, 10, 13);
  assert.deepEqual(back, { start: 4, end: 5, text: "留" });

  // CRLF DOM 选区往返不破坏原始换行
  const crlf = "行一\r\n新客🌟留存\r\n行三";
  const domRendered = crlf.replaceAll("\r\n", "\n");
  const domIdx = domRendered.indexOf("留");
  const mapped = domSelectionToRawUtf8Range(crlf, domIdx, domIdx + 1);
  assert.ok(mapped);
  assert.equal(mapped.quote, "留");
  assert.equal(
    Buffer.from(crlf, "utf8").subarray(mapped.start, mapped.end).toString("utf8"),
    "留",
  );
  // 跨行选区保留原 CRLF 字节，不静默转 LF
  const multi = domSelectionToRawUtf8Range(crlf, 0, 5);
  assert.ok(multi);
  assert.equal(multi.quote, "行一\r\n新客");
  const lfMismatch = verifyVoucher(
    crlf,
    {
      tier: "excerpt_anchor",
      unit: "utf8_bytes",
      quote: "行一\n新客",
    },
    now,
    "ops",
  );
  assert.equal(lfMismatch.status, "mismatch");

  // 拒绝空引文、越界、截断 UTF-8 码点、劈开组合字素与家庭 emoji
  assert.equal(
    verifyVoucher(
      sample,
      { tier: "excerpt_anchor", unit: "utf8_bytes", quote: "" },
      now,
      "ops",
    ).status,
    "mismatch",
  );
  assert.equal(
    verifyVoucher(
      sample,
      {
        tier: "excerpt_anchor",
        unit: "utf8_bytes",
        start: 11,
        end: 13,
        quote: "留",
      },
      now,
      "ops",
    ).status,
    "mismatch",
  );
  const family = "前👨‍👩‍👧‍👦后";
  const famStart = Buffer.byteLength("前", "utf8");
  // Split inside ZWJ family emoji at UTF-8 codepoint boundary (after 👨)
  const splitInsideFamily = famStart + Buffer.byteLength("👨", "utf8");
  assert.equal(utf8ToUtf16Range(family, famStart, splitInsideFamily), null);
  const accent = "前e\u0301后";
  const accStart = Buffer.byteLength("前", "utf8");
  assert.equal(utf8ToUtf16Range(accent, accStart, accStart + 1), null);
});

run("OPT-002", "错片段与外部自报分级明确区分", () => {
  const raw = "  保留前导空白：退出事件正常上报  ";
  const bad = verifyVoucher(
    raw,
    {
      tier: "excerpt_anchor",
      unit: "utf8_bytes",
      start: 2,
      end: 14,
      quote: "不匹配片段",
    },
    now,
    "dev",
  );
  assert.equal(bad.status, "mismatch");
  assert.equal(summarizeVoucherStatus([bad]), "mismatch");

  const ext = verifyVoucher(
    undefined,
    {
      tier: "external_locator",
      unit: "utf8_bytes",
      start: 0,
      end: Buffer.byteLength("外部原文摘录", "utf8"),
      quote: "外部原文摘录",
      snapshotHash: sha256Bytes("上游原件字节"),
    },
    now,
    "dev",
  );
  assert.equal(ext.status, "self_reported");
  assert.equal(ext.semanticVerified, false);
});

run("OPT-003", "改版快照冲突与多处同文消歧禁止默认选首处", () => {
  const v1 = "版本一：甲留乙留";
  const v2 = "版本二：甲留乙留";
  const stale = verifyVoucher(
    v2,
    {
      tier: "excerpt_anchor",
      unit: "utf8_bytes",
      start: Buffer.byteLength("版本一：甲", "utf8"),
      end: Buffer.byteLength("版本一：甲留", "utf8"),
      quote: "留",
      snapshotHash: sha256Bytes(v1),
    },
    now,
    "ops",
  );
  assert.equal(stale.status, "mismatch");
  assert.equal(stale.needsRelocation, true);

  // 同句重复无上下文 -> 拒绝默认选首处
  const dup = verifyVoucher(
    "甲留乙留",
    { tier: "excerpt_anchor", unit: "utf8_bytes", quote: "留" },
    now,
    "ops",
  );
  assert.equal(dup.status, "mismatch");
  assert.equal(dup.candidates?.length, 2);

  // 提供唯一上下文 -> 建议重定位但不直接标为已验
  const uniqueHit = verifyVoucher(
    "甲留乙留",
    { tier: "excerpt_anchor", unit: "utf8_bytes", quote: "留", prefix: "乙" },
    now,
    "ops",
  );
  assert.equal(uniqueHit.status, "self_reported");
  assert.equal(uniqueHit.needsRelocation, true);
  assert.equal(uniqueHit.start, Buffer.byteLength("甲留乙", "utf8"));

  // 同分上下文 -> 仍拒绝默认选首处
  const tied = verifyVoucher(
    "A留B与A留B",
    {
      tier: "excerpt_anchor",
      unit: "utf8_bytes",
      quote: "留",
      prefix: "A",
      suffix: "B",
    },
    now,
    "ops",
  );
  assert.equal(tied.status, "mismatch");
  assert.equal(tied.candidates?.length, 2);
});

const validInputs = [
  {
    role: "back",
    aggregation: "count_distinct" as const,
    dedupKey: "user_id",
    filters: { app: "a" },
  },
  {
    role: "total",
    aggregation: "count_distinct" as const,
    dedupKey: "user_id",
    filters: { app: "a" },
  },
];

run("OPT-006", "比例、百分比、百分点单位冲突识别并保留原值与口径单位", () => {
  for (const unit of ["percent", "pp"] as const) {
    const r = evaluateMetricContract(
      {
        metricRef: "demo.d1@v1",
        unit,
        formula: "back / total",
        inputs: validInputs,
      },
      catalog,
    );
    assert.equal(r.status, "conflict");
    assert.equal(r.declaredUnit, unit);
    assert.equal(r.approvedUnit, "ratio");
    assert.ok(r.issues.some((i) => i.code === "unit_mismatch"));
  }
});

run("OPT-007", "正常公式、反转公式、缺分母与非法公式校验", () => {
  const ok = evaluateMetricContract(
    {
      metricRef: "demo.d1@v1",
      unit: "ratio",
      formula: "back / total",
      inputs: validInputs,
    },
    catalog,
  );
  assert.equal(ok.status, "consistent");

  const rev = evaluateMetricContract(
    {
      metricRef: "demo.d1@v1",
      unit: "ratio",
      formula: "total / back",
      inputs: validInputs,
    },
    catalog,
  );
  assert.equal(rev.status, "conflict");
  assert.ok(rev.issues.some((i) => i.code === "formula_mismatch"));

  const missingDenom = evaluateMetricContract(
    {
      metricRef: "demo.d1@v1",
      unit: "ratio",
      formula: "back / total",
      inputs: [validInputs[0]],
    },
    catalog,
  );
  assert.equal(missingDenom.status, "conflict");
  assert.ok(missingDenom.issues.some((i) => i.code === "missing_role"));

  const arbitrary = evaluateMetricContract(
    {
      metricRef: "demo.d1@v1",
      unit: "ratio",
      formula: "process.exit(1)",
      inputs: validInputs,
    },
    catalog,
  );
  assert.equal(arbitrary.status, "conflict");
  assert.ok(arbitrary.issues.some((i) => i.code === "formula_invalid"));
});

run("OPT-009", "人群交集未知禁止相加，补齐交集后允许", () => {
  const unknown = evaluateMetricContract(
    {
      metricRef: "demo.d1@v1",
      unit: "ratio",
      formula: "back / total",
      inputs: validInputs,
      population: {
        groups: ["A渠道", "B渠道"],
        sumAttempted: true,
        overlapKnown: false,
      },
    },
    catalog,
  );
  assert.equal(unknown.status, "conflict");
  assert.ok(unknown.issues.some((i) => i.code === "unknown_overlap"));

  const known = evaluateMetricContract(
    {
      metricRef: "demo.d1@v1",
      unit: "ratio",
      formula: "back / total",
      inputs: validInputs,
      population: {
        groups: ["A渠道", "B渠道"],
        sumAttempted: true,
        overlapKnown: true,
        intersectionSize: 42,
      },
    },
    catalog,
  );
  assert.equal(known.status, "consistent");
});

run("OPT-010", "覆盖全部十组 WBO 向量及未成熟窗口、目录补值未确认标记", () => {
  // 未声明指标 ID 不计通过
  assert.equal(evaluateMetricContract({}, catalog).status, "undeclared");
  // 未知版本
  assert.equal(
    evaluateMetricContract(
      { metricRef: "demo.d2@v1", unit: "ratio", formula: "back / total" },
      catalog,
    ).status,
    "unknown_version",
  );
  // 目录补值必须标明未确认出处，不视作 consistent
  const filled = evaluateMetricContract(
    { metricRef: "demo.d1@v1", inputs: validInputs },
    catalog,
  );
  assert.equal(filled.status, "catalog_default_unconfirmed");
  assert.deepEqual(filled.filledFromCatalog, ["unit", "formula"]);
  assert.equal(filled.catalogVersion, "v1");
  // 聚合改 sum
  const sum = evaluateMetricContract(
    {
      metricRef: "demo.d1@v1",
      unit: "ratio",
      formula: "back / total",
      inputs: [
        validInputs[0],
        { ...validInputs[1], aggregation: "sum" },
      ],
    },
    catalog,
  );
  assert.equal(sum.status, "conflict");
  assert.ok(sum.issues.some((i) => i.code === "aggregation_mismatch"));
  // 过滤维度错位
  const filter = evaluateMetricContract(
    {
      metricRef: "demo.d1@v1",
      unit: "ratio",
      formula: "back / total",
      inputs: [
        validInputs[0],
        { ...validInputs[1], filters: { app: "b" } },
      ],
    },
    catalog,
  );
  assert.equal(filter.status, "conflict");
  assert.ok(filter.issues.some((i) => i.code === "filter_misaligned"));
  // 常量替代
  const literal = evaluateMetricContract(
    {
      metricRef: "demo.d1@v1",
      unit: "ratio",
      formula: "back / total",
      inputs: [
        validInputs[0],
        { ...validInputs[1], isLiteral: true },
      ],
    },
    catalog,
  );
  assert.equal(literal.status, "conflict");
  assert.ok(literal.issues.some((i) => i.code === "literal_disallowed"));
  // 未成熟窗口
  const unmature = evaluateMetricContract(
    {
      metricRef: "demo.d1@v1",
      unit: "ratio",
      formula: "back / total",
      inputs: validInputs,
      window: { mature: false, observedDays: 3 },
    },
    catalog,
  );
  assert.equal(unmature.status, "conflict");
  assert.ok(unmature.issues.some((i) => i.code === "window_unmature"));
});

run("OPT-011", "中文表格数字与列名改动可识别且双向逐字复原", () => {
  const before = "| 指标 | 留存率 |\n| --- | --- |\n| 新客 | 12.01% |\n";
  const after = "| 指标 | 七日留存率 |\n| --- | --- |\n| 新客 | 12.11% |\n";
  const d = diffText(before, after);
  assert.equal(d.degraded, false);
  assert.equal(d.hasChanges, true);
  assert.deepEqual(reconstructSides(d.rows), { before, after });
  const rep = d.rows.filter((r) => r.kind === "replace");
  assert.equal(rep.length, 2);
});

run("OPT-012", "段落移动、重复行、CRLF、组合重音与家庭 emoji 零字素破坏", () => {
  const before =
    "第一段：重复行\r\n重复行\r\n家庭👨‍👩‍👧测试 café(e\u0301)\r\n尾行\r\n";
  const after =
    "重复行\r\n家庭👨‍👩‍👧‍👦测试 cafe\u0302\r\n第一段：重复行已微调\r\n尾行";
  const d = diffText(before, after);
  assert.equal(d.degraded, false);
  assert.equal(d.hasChanges, true);
  assert.deepEqual(reconstructSides(d.rows), { before, after });
  // Every inline span must contain only complete grapheme clusters (never splitting ZWJ or combining marks).
  for (const r of d.rows) {
    if (r.kind === "replace") {
      for (const sp of r.inline) {
        assert.equal(splitGraphemes(sp.text).join(""), sp.text);
        assert.ok(!sp.text.startsWith("\u200d") && !sp.text.endsWith("\u200d"));
        assert.ok(!sp.text.startsWith("\u0301") && !sp.text.startsWith("\u0302"));
      }
    }
  }
});

run("OPT-015", "编辑距离超限与复原不符降级展示完整文本且不误报无变更", () => {
  const a = "甲".repeat(300);
  const b = "乙".repeat(300);
  const over = diffText(a, b, { maxEditLength: 20 });
  assert.equal(over.degraded, true);
  assert.equal(over.hasChanges, true);
  assert.equal(over.before, a);
  assert.equal(over.after, b);

  const forced = diffText("原句一", "原句二", { forceMismatch: true });
  assert.equal(forced.degraded, true);
  assert.equal(forced.hasChanges, true);
});

run("OPT-023", "3 / 1,000 / 10,000 节点有向环有界迭代无栈溢出且隐藏节点不改变可见计数", () => {
  for (const n of [3, 1000, 10000]) {
    const getEdges = (id: string): GraphEdge[] => {
      const idx = Number(id.slice(1));
      return [{ from: id, to: "n" + ((idx + 1) % n), relation: "depends" }];
    };
    const bounded = traverseBounded({
      starts: ["n0"],
      getEdges,
      canVisitNode: () => true,
      maxDepth: n <= 1000 ? n + 5 : 500,
      maxNodes: n <= 1000 ? n + 5 : 500,
    });
    if (n <= 1000) {
      assert.equal(bounded.visitedCount, n);
      assert.equal(bounded.truncated, false);
      assert.equal(bounded.cycles.length, 1);
    } else {
      assert.equal(bounded.visitedCount, 500);
      assert.equal(bounded.truncated, true);
      assert.ok(bounded.nextCursor);
    }
  }
  // Hidden nodes must not alter visible count or leak into output
  const hiddenEdges = new Map<string, GraphEdge[]>([
    [
      "v1",
      [
        { from: "v1", to: "v2", relation: "depends" },
        { from: "v1", to: "secret", relation: "depends" },
      ],
    ],
    ["v2", [{ from: "v2", to: "v1", relation: "depends" }]],
    ["secret", [{ from: "secret", to: "v2", relation: "depends" }]],
  ]);
  const res = traverseBounded({
    starts: ["v1"],
    getEdges: (id) => hiddenEdges.get(id) ?? [],
    canVisitNode: (id) => id !== "secret",
    maxDepth: 10,
    maxNodes: 10,
  });
  assert.deepEqual(res.nodes, ["v1", "v2"]);
  assert.equal(res.visitedCount, 2);
  assert.equal(res.truncated, false);
  // Half-open validity touching check
  assert.equal(intervalsOverlap(100, 200, 200, 300), false);
  assert.equal(intervalsOverlap(100, 250, 200, 300), true);
});

mkdirSync(".artifacts", { recursive: true });
writeFileSync(".artifacts/p0-unit.json", JSON.stringify(results, null, 2));
console.log("p0-unit passed:", results.length);
