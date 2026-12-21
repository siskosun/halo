import { diffArrays, diffLines } from "diff";

export type InlineSpan = {
  kind: "equal" | "removed" | "added";
  text: string;
};

export type DiffRow =
  | { kind: "equal"; text: string }
  | { kind: "removed"; text: string }
  | { kind: "added"; text: string }
  | {
      kind: "replace";
      before: string;
      after: string;
      inline: InlineSpan[];
    };

export type TextDiffResult = {
  degraded: boolean;
  hasChanges: boolean;
  reason?: string;
  before: string;
  after: string;
  rows: DiffRow[];
};

export type DiffOptions = {
  maxChars?: number;
  maxEditLength?: number;
  forceMismatch?: boolean;
};

const graphemeSeg = new Intl.Segmenter("zh", { granularity: "grapheme" });

export function splitGraphemes(text: string): string[] {
  const out: string[] = [];
  for (const s of graphemeSeg.segment(text)) out.push(s.segment);
  return out;
}

// Keep \r\n intact at line ends so CRLF is never split or converted to LF.
function splitLinesPreserve(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\r" && text[i + 1] === "\n") {
      out.push(text.slice(start, i + 2));
      i++;
      start = i + 1;
    } else if (text[i] === "\n") {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

export function reconstructSides(rows: DiffRow[]): {
  before: string;
  after: string;
} {
  let before = "";
  let after = "";
  for (const r of rows) {
    if (r.kind === "equal") {
      before += r.text;
      after += r.text;
    } else if (r.kind === "removed") {
      before += r.text;
    } else if (r.kind === "added") {
      after += r.text;
    } else {
      for (const span of r.inline) {
        if (span.kind !== "added") before += span.text;
        if (span.kind !== "removed") after += span.text;
      }
    }
  }
  return { before, after };
}

export function diffText(
  before: string,
  after: string,
  opts: DiffOptions = {},
): TextDiffResult {
  const maxChars = opts.maxChars ?? 2000;
  const maxEditLength = opts.maxEditLength ?? 200;
  const hasChanges = before !== after;
  const degrade = (reason: string): TextDiffResult => ({
    degraded: true,
    hasChanges,
    reason,
    before,
    after,
    rows: [],
  });

  if (before.length > maxChars || after.length > maxChars) {
    return degrade("文本超过对比字数上限，已降级展示完整文本");
  }
  if (opts.forceMismatch) {
    return degrade("差异逐字复原核对未通过，已降级展示完整文本");
  }
  if (!hasChanges) {
    return {
      degraded: false,
      hasChanges: false,
      before,
      after,
      rows: before
        ? splitLinesPreserve(before).map((text) => ({ kind: "equal", text }))
        : [],
    };
  }

  const lineChanges = diffLines(before, after, { maxEditLength });
  if (!lineChanges) {
    return degrade("变更超出编辑距离上限，已降级展示完整文本");
  }

  const lineBefore = lineChanges
    .filter((c) => !c.added)
    .map((c) => c.value)
    .join("");
  const lineAfter = lineChanges
    .filter((c) => !c.removed)
    .map((c) => c.value)
    .join("");
  if (lineBefore !== before || lineAfter !== after) {
    return degrade("行级差异复原核对不符，已降级展示完整文本");
  }

  const rows: DiffRow[] = [];
  for (let i = 0; i < lineChanges.length; i++) {
    const cur = lineChanges[i];
    const next = lineChanges[i + 1];
    if (cur.removed && next?.added) {
      const remLines = splitLinesPreserve(cur.value);
      const addLines = splitLinesPreserve(next.value);
      const paired = Math.min(remLines.length, addLines.length);
      for (let j = 0; j < paired; j++) {
        const oldLine = remLines[j];
        const newLine = addLines[j];
        const gDiff = diffArrays(
          splitGraphemes(oldLine),
          splitGraphemes(newLine),
          { maxEditLength },
        );
        if (!gDiff) {
          return degrade("行内变更超出编辑距离上限，已降级展示完整文本");
        }
        const inline: InlineSpan[] = gDiff.map((chunk) => ({
          kind: chunk.added ? "added" : chunk.removed ? "removed" : "equal",
          text: chunk.value.join(""),
        }));
        const oldCheck = inline
          .filter((s) => s.kind !== "added")
          .map((s) => s.text)
          .join("");
        const newCheck = inline
          .filter((s) => s.kind !== "removed")
          .map((s) => s.text)
          .join("");
        if (oldCheck !== oldLine || newCheck !== newLine) {
          rows.push({ kind: "removed", text: oldLine });
          rows.push({ kind: "added", text: newLine });
        } else {
          rows.push({
            kind: "replace",
            before: oldLine,
            after: newLine,
            inline,
          });
        }
      }
      for (let j = paired; j < remLines.length; j++)
        rows.push({ kind: "removed", text: remLines[j] });
      for (let j = paired; j < addLines.length; j++)
        rows.push({ kind: "added", text: addLines[j] });
      i++;
    } else if (cur.removed) {
      for (const text of splitLinesPreserve(cur.value))
        rows.push({ kind: "removed", text });
    } else if (cur.added) {
      for (const text of splitLinesPreserve(cur.value))
        rows.push({ kind: "added", text });
    } else {
      for (const text of splitLinesPreserve(cur.value))
        rows.push({ kind: "equal", text });
    }
  }

  const rebuilt = reconstructSides(rows);
  if (rebuilt.before !== before || rebuilt.after !== after) {
    return degrade("最终差异复原核对不符，已降级展示完整文本");
  }

  return {
    degraded: false,
    hasChanges: true,
    before,
    after,
    rows,
  };
}

export type ClaimComparable = {
  body: string;
  limits?: string;
  verify?: string;
  trigger?: string;
  exceptions?: string;
  counter?: string;
  from?: number;
  until?: number;
  promote?: boolean;
  channel?: string;
  metric?: string;
  cohort?: string;
  refs?: string[];
  sources?: {
    id: string;
    source: string;
    revision?: string;
    locator: string;
    live?: boolean;
  }[];
};

export type FieldChange = {
  field: string;
  label: string;
  before: string;
  after: string;
  severity: "warn" | "info";
  note?: string;
};

export type StructuredDiff = {
  body: TextDiffResult;
  flags: {
    scopeWidened: boolean;
    exceptionsReduced: boolean;
    validityExtended: boolean;
    evidenceChanged: boolean;
    evidenceWithdrawn: boolean;
  };
  addedRefs: string[];
  removedRefs: string[];
  withdrawnSources: string[];
  fieldChanges: FieldChange[];
  hasAnyChange: boolean;
};

export function diffStructuredClaim(
  base: ClaimComparable,
  next: ClaimComparable,
  opts?: DiffOptions,
): StructuredDiff {
  const body = diffText(base.body || "", next.body || "", opts);
  const fieldChanges: FieldChange[] = [];

  const scopeDimsWidened = Boolean(
    (base.channel && !next.channel) ||
      (base.metric && !next.metric) ||
      (base.cohort && !next.cohort) ||
      (next.promote && !base.promote),
  );
  const limitsChanged = (base.limits || "") !== (next.limits || "");
  const scopeWidened = Boolean(scopeDimsWidened || limitsChanged);
  if (limitsChanged) {
    fieldChanges.push({
      field: "limits",
      label: "适用范围与限制",
      before: base.limits || "未填写",
      after: next.limits || "未填写",
      severity: "warn",
      note: "适用范围变化，请确认是否放宽",
    });
  }
  if (scopeDimsWidened) {
    fieldChanges.push({
      field: "scope",
      label: "适用维度 / 推广",
      before: [
        base.channel && `渠道:${base.channel}`,
        base.metric && `口径:${base.metric}`,
        base.cohort && `人群:${base.cohort}`,
        base.promote ? "已申请推广" : "当前范围",
      ]
        .filter(Boolean)
        .join(" · "),
      after: [
        next.channel && `渠道:${next.channel}`,
        next.metric && `口径:${next.metric}`,
        next.cohort && `人群:${next.cohort}`,
        next.promote ? "申请推广" : "当前范围",
      ]
        .filter(Boolean)
        .join(" · "),
      severity: "warn",
      note: "维度限制减少或申请推广",
    });
  }

  const exceptionsReduced = Boolean(
    base.exceptions &&
      (!next.exceptions || next.exceptions.trim() !== base.exceptions.trim()),
  );
  if ((base.exceptions || "") !== (next.exceptions || "")) {
    fieldChanges.push({
      field: "exceptions",
      label: "例外条件",
      before: base.exceptions || "无",
      after: next.exceptions || "已删除",
      severity: exceptionsReduced ? "warn" : "info",
      note: !next.exceptions && base.exceptions ? "原例外条件已删除" : undefined,
    });
  }

  const baseFrom = base.from ?? 0;
  const nextFrom = next.from ?? 0;
  const baseUntil = base.until ?? Infinity;
  const nextUntil = next.until ?? Infinity;
  const validityExtended = nextUntil > baseUntil || nextFrom < baseFrom;
  if (baseFrom !== nextFrom || baseUntil !== nextUntil) {
    const fmt = (ts: number, infLabel: string) =>
      ts === 0
        ? "不限起始"
        : ts === Infinity
          ? infLabel
          : new Date(ts)
              .toLocaleString("zh-CN", {
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
                hour12: false,
              })
              .replaceAll("/", "-");
    fieldChanges.push({
      field: "validity",
      label: "有效时段",
      before: `${fmt(baseFrom, "永久")} ～ ${fmt(baseUntil, "不限截止")}`,
      after: `${fmt(nextFrom, "永久")} ～ ${fmt(nextUntil, "不限截止")}`,
      severity: validityExtended ? "warn" : "info",
      note: validityExtended ? "有效期范围已延长" : undefined,
    });
  }

  for (const [key, lbl] of [
    ["verify", "核实方法"],
    ["trigger", "复查条件"],
    ["counter", "已知反例"],
  ] as const) {
    if ((base[key] || "") !== (next[key] || "")) {
      fieldChanges.push({
        field: key,
        label: lbl,
        before: base[key] || "无",
        after: next[key] || "无",
        severity: key === "counter" && base.counter && !next.counter ? "warn" : "info",
      });
    }
  }

  const baseRefSet = new Set(
    base.refs ?? base.sources?.map((s) => s.id) ?? [],
  );
  const nextRefSet = new Set(
    next.refs ?? next.sources?.map((s) => s.id) ?? [],
  );
  const addedRefs = [...nextRefSet].filter((r) => !baseRefSet.has(r));
  const removedRefs = [...baseRefSet].filter((r) => !nextRefSet.has(r));
  const withdrawnSources = [
    ...(base.sources ?? []),
    ...(next.sources ?? []),
  ]
    .filter((s) => s.live === false)
    .map((s) => `${s.source} · ${s.locator}`);
  const uniqueWithdrawn = [...new Set(withdrawnSources)];
  const evidenceChanged = addedRefs.length > 0 || removedRefs.length > 0;
  const evidenceWithdrawn = uniqueWithdrawn.length > 0;
  if (evidenceChanged || evidenceWithdrawn) {
    const fmtSources = (c: ClaimComparable) =>
      c.sources?.length
        ? c.sources
            .map((s) => `${s.source}/${s.locator}${s.live === false ? "(已撤回)" : ""}`)
            .join("；")
        : (c.refs ?? []).join("、") || "无";
    fieldChanges.push({
      field: "sources",
      label: "原始依据",
      before: fmtSources(base),
      after: fmtSources(next),
      severity: removedRefs.length > 0 || evidenceWithdrawn ? "warn" : "info",
      note: evidenceWithdrawn
        ? "存在已撤回来源"
        : removedRefs.length > 0
          ? "移除了原依据"
          : "新增了依据",
    });
  }

  return {
    body,
    flags: {
      scopeWidened,
      exceptionsReduced,
      validityExtended,
      evidenceChanged,
      evidenceWithdrawn,
    },
    addedRefs,
    removedRefs,
    withdrawnSources: uniqueWithdrawn,
    fieldChanges,
    hasAnyChange: body.hasChanges || fieldChanges.length > 0,
  };
}
