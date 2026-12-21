import { createHash } from "node:crypto";

export type VoucherTier = "excerpt_anchor" | "external_locator";
export type VoucherStatus =
  | "legacy"
  | "missing_source"
  | "self_reported"
  | "verified"
  | "mismatch";

export type VoucherInput = {
  tier: VoucherTier;
  target?: "body" | "attachment";
  evidenceId?: string;
  unit: "utf8_bytes";
  start?: number;
  end?: number;
  quote: string;
  prefix?: string;
  suffix?: string;
  snapshotHash?: string;
  quoteHash?: string;
};

export type VoucherCandidate = {
  start: number;
  end: number;
  score: number;
};

export type VoucherResult = {
  tier: VoucherTier;
  status: VoucherStatus;
  unit: "utf8_bytes";
  evidenceId?: string;
  target?: "body" | "attachment";
  start?: number;
  end?: number;
  snapshotHash?: string;
  quoteHash?: string;
  semanticVerified: false;
  needsRelocation?: boolean;
  candidates?: VoucherCandidate[];
  selector?: {
    dataPosition?: { type: "DataPositionSelector"; start: number; end: number };
    textQuote: {
      type: "TextQuoteSelector";
      exact: string;
      prefix?: string;
      suffix?: string;
    };
  };
  reason?: string;
  checkedAt: number;
  checkedBy: string;
};

const graphemeSegmenter = new Intl.Segmenter("zh", { granularity: "grapheme" });
const decoder = new TextDecoder("utf-8", { fatal: true });

export function sha256Bytes(input: Buffer | string): string {
  return createHash("sha256")
    .update(typeof input === "string" ? Buffer.from(input, "utf8") : input)
    .digest("hex");
}

export function isUtf8Boundary(buf: Buffer, offset: number): boolean {
  if (!Number.isInteger(offset) || offset < 0 || offset > buf.length)
    return false;
  if (offset === 0 || offset === buf.length) return true;
  // UTF-8 continuation bytes have top two bits 10xxxxxx (0x80..0xbf).
  return (buf[offset] & 0xc0) !== 0x80;
}

export function graphemeBoundaries(text: string): Set<number> {
  const set = new Set<number>([0, text.length]);
  for (const seg of graphemeSegmenter.segment(text)) set.add(seg.index);
  return set;
}

export function utf16ToUtf8Range(
  raw: string,
  start16: number,
  end16: number,
): { start: number; end: number } | null {
  if (
    !Number.isInteger(start16) ||
    !Number.isInteger(end16) ||
    start16 < 0 ||
    end16 > raw.length ||
    start16 >= end16
  )
    return null;
  const bounds = graphemeBoundaries(raw);
  if (!bounds.has(start16) || !bounds.has(end16)) return null;
  const start = Buffer.byteLength(raw.slice(0, start16), "utf8");
  const end = start + Buffer.byteLength(raw.slice(start16, end16), "utf8");
  return { start, end };
}

export function utf8ToUtf16Range(
  raw: string,
  start8: number,
  end8: number,
): { start: number; end: number; text: string } | null {
  const buf = Buffer.from(raw, "utf8");
  if (
    !Number.isInteger(start8) ||
    !Number.isInteger(end8) ||
    start8 < 0 ||
    end8 > buf.length ||
    start8 >= end8 ||
    !isUtf8Boundary(buf, start8) ||
    !isUtf8Boundary(buf, end8)
  )
    return null;
  let before: string;
  let slice: string;
  try {
    before = decoder.decode(buf.subarray(0, start8));
    slice = decoder.decode(buf.subarray(start8, end8));
  } catch {
    return null;
  }
  const start16 = before.length;
  const end16 = start16 + slice.length;
  const bounds = graphemeBoundaries(raw);
  if (!bounds.has(start16) || !bounds.has(end16)) return null;
  return { start: start16, end: end16, text: slice };
}

// Browser <textarea> and DOM selection normalize CRLF (\r\n) to LF (\n).
// Map normalized UTF-16 selection indices back onto original raw UTF-8 byte bounds.
export function domSelectionToRawUtf8Range(
  raw: string,
  domStart16: number,
  domEnd16: number,
): { start: number; end: number; quote: string } | null {
  const map: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    map.push(i);
    if (raw[i] === "\r" && raw[i + 1] === "\n") i++;
  }
  map.push(raw.length);
  if (
    !Number.isInteger(domStart16) ||
    !Number.isInteger(domEnd16) ||
    domStart16 < 0 ||
    domEnd16 >= map.length ||
    domStart16 >= domEnd16
  )
    return null;
  const rawStart16 = map[domStart16];
  const rawEnd16 = map[domEnd16];
  const bytes = utf16ToUtf8Range(raw, rawStart16, rawEnd16);
  if (!bytes) return null;
  return { ...bytes, quote: raw.slice(rawStart16, rawEnd16) };
}

function buildSelector(
  anchor: VoucherInput,
  start?: number,
  end?: number,
): VoucherResult["selector"] {
  return {
    ...(start !== undefined && end !== undefined
      ? {
          dataPosition: {
            type: "DataPositionSelector" as const,
            start,
            end,
          },
        }
      : {}),
    textQuote: {
      type: "TextQuoteSelector" as const,
      exact: anchor.quote,
      ...(anchor.prefix ? { prefix: anchor.prefix } : {}),
      ...(anchor.suffix ? { suffix: anchor.suffix } : {}),
    },
  };
}

export function locateQuoteBytes(
  raw: string,
  quote: string,
  prefix?: string,
  suffix?: string,
): VoucherCandidate[] {
  if (!quote) return [];
  const rawBuf = Buffer.from(raw, "utf8");
  const quoteBuf = Buffer.from(quote, "utf8");
  const prefixBuf = prefix ? Buffer.from(prefix, "utf8") : null;
  const suffixBuf = suffix ? Buffer.from(suffix, "utf8") : null;
  const bounds = graphemeBoundaries(raw);
  const found: VoucherCandidate[] = [];
  for (let pos = 0; pos <= rawBuf.length - quoteBuf.length; ) {
    const idx = rawBuf.indexOf(quoteBuf, pos);
    if (idx < 0) break;
    const end = idx + quoteBuf.length;
    if (isUtf8Boundary(rawBuf, idx) && isUtf8Boundary(rawBuf, end)) {
      const u16Start = decoder.decode(rawBuf.subarray(0, idx)).length;
      const u16End = u16Start + quote.length;
      if (bounds.has(u16Start) && bounds.has(u16End)) {
        let score = 0;
        if (
          prefixBuf &&
          idx >= prefixBuf.length &&
          rawBuf.subarray(idx - prefixBuf.length, idx).equals(prefixBuf)
        )
          score += prefixBuf.length;
        if (
          suffixBuf &&
          end + suffixBuf.length <= rawBuf.length &&
          rawBuf.subarray(end, end + suffixBuf.length).equals(suffixBuf)
        )
          score += suffixBuf.length;
        found.push({ start: idx, end, score });
      }
    }
    pos = idx + 1;
  }
  return found.sort((a, b) => b.score - a.score || a.start - b.start);
}

export function verifyVoucher(
  raw: string | undefined,
  anchor: VoucherInput,
  now: number,
  by: string,
): VoucherResult {
  const quoteHash = anchor.quote ? sha256Bytes(anchor.quote) : undefined;
  const base = {
    tier: anchor.tier,
    unit: anchor.unit,
    evidenceId: anchor.evidenceId,
    target: anchor.target,
    quoteHash,
    semanticVerified: false as const,
    checkedAt: now,
    checkedBy: by,
  };
  if (!anchor.quote || anchor.quote.length === 0) {
    return {
      ...base,
      status: "mismatch",
      reason: "引文为空，不能建立有效定位凭证",
    };
  }
  if (anchor.quoteHash && anchor.quoteHash !== quoteHash) {
    return {
      ...base,
      status: "mismatch",
      reason: "引文摘要与提交文本不符",
    };
  }
  if (
    (anchor.start !== undefined) !== (anchor.end !== undefined) ||
    (anchor.start !== undefined &&
      anchor.end !== undefined &&
      (!Number.isInteger(anchor.start) ||
        !Number.isInteger(anchor.end) ||
        anchor.start < 0 ||
        anchor.start >= anchor.end))
  ) {
    return {
      ...base,
      status: "mismatch",
      reason: "字节区间不合法",
    };
  }

  // External locator: original source bytes remain in the upstream domain.
  if (anchor.tier === "external_locator") {
    if (
      anchor.start !== undefined &&
      anchor.end !== undefined &&
      anchor.end - anchor.start !== Buffer.byteLength(anchor.quote, "utf8")
    ) {
      return {
        ...base,
        status: "mismatch",
        start: anchor.start,
        end: anchor.end,
        snapshotHash: anchor.snapshotHash,
        reason: "外部定位字节长度与引文 UTF-8 长度不一致",
      };
    }
    return {
      ...base,
      status: "self_reported",
      start: anchor.start,
      end: anchor.end,
      snapshotHash: anchor.snapshotHash,
      selector: buildSelector(anchor, anchor.start, anchor.end),
      reason: "受限原件留在原域，当前为员工自报定位，未经独立网关验签",
    };
  }

  // Excerpt anchor: verify strictly against server-held raw UTF-8 bytes without CRLF normalization.
  if (raw === undefined) {
    return {
      ...base,
      status: "missing_source",
      reason: "缺少对应的站内原始摘录内容",
    };
  }
  const rawBuf = Buffer.from(raw, "utf8");
  const actualHash = sha256Bytes(rawBuf);
  if (anchor.snapshotHash && anchor.snapshotHash !== actualHash) {
    const candidates = locateQuoteBytes(
      raw,
      anchor.quote,
      anchor.prefix,
      anchor.suffix,
    );
    return {
      ...base,
      status: "mismatch",
      snapshotHash: actualHash,
      needsRelocation: candidates.length > 0,
      candidates: candidates.length ? candidates : undefined,
      selector: buildSelector(anchor),
      reason: "原件版本或快照摘要已变化，禁止静默迁移旧定位，请重新定位核验",
    };
  }

  // Explicit byte interval verification
  if (anchor.start !== undefined && anchor.end !== undefined) {
    const mapped = utf8ToUtf16Range(raw, anchor.start, anchor.end);
    if (!mapped) {
      return {
        ...base,
        status: "mismatch",
        start: anchor.start,
        end: anchor.end,
        snapshotHash: actualHash,
        reason: "区间越界、截断 UTF-8 码点或破坏组合字素边界",
      };
    }
    const exactBytes = rawBuf
      .subarray(anchor.start, anchor.end)
      .equals(Buffer.from(anchor.quote, "utf8"));
    if (!exactBytes) {
      return {
        ...base,
        status: "mismatch",
        start: anchor.start,
        end: anchor.end,
        snapshotHash: actualHash,
        reason: "指定原始字节区间与提交引文不符",
      };
    }
    if (anchor.prefix) {
      const pBuf = Buffer.from(anchor.prefix, "utf8");
      if (
        anchor.start < pBuf.length ||
        !rawBuf.subarray(anchor.start - pBuf.length, anchor.start).equals(pBuf)
      )
        return {
          ...base,
          status: "mismatch",
          start: anchor.start,
          end: anchor.end,
          snapshotHash: actualHash,
          reason: "前文上下文与指定区间不符",
        };
    }
    if (anchor.suffix) {
      const sBuf = Buffer.from(anchor.suffix, "utf8");
      if (
        anchor.end + sBuf.length > rawBuf.length ||
        !rawBuf.subarray(anchor.end, anchor.end + sBuf.length).equals(sBuf)
      )
        return {
          ...base,
          status: "mismatch",
          start: anchor.start,
          end: anchor.end,
          snapshotHash: actualHash,
          reason: "后文上下文与指定区间不符",
        };
    }
    return {
      ...base,
      status: "verified",
      start: anchor.start,
      end: anchor.end,
      snapshotHash: actualHash,
      selector: buildSelector(anchor, anchor.start, anchor.end),
    };
  }

  // Quote-only lookup / disambiguation (never auto-verify or silently pick first tied candidate)
  const candidates = locateQuoteBytes(
    raw,
    anchor.quote,
    anchor.prefix,
    anchor.suffix,
  );
  if (!candidates.length) {
    return {
      ...base,
      status: "mismatch",
      snapshotHash: actualHash,
      reason: "原文中未找到完全匹配的原始字节引文（不转换换行符）",
    };
  }
  const hasContext = Boolean(anchor.prefix || anchor.suffix);
  if (candidates.length === 1) {
    if (hasContext && candidates[0].score === 0) {
      return {
        ...base,
        status: "mismatch",
        snapshotHash: actualHash,
        reason: "上下文线索与原文位置不符",
      };
    }
    return {
      ...base,
      status: "self_reported",
      start: candidates[0].start,
      end: candidates[0].end,
      snapshotHash: actualHash,
      needsRelocation: true,
      candidates,
      selector: buildSelector(anchor, candidates[0].start, candidates[0].end),
      reason: "仅提供引文，已给出唯一建议字节区间，需确认重定位",
    };
  }
  const [best, second] = candidates;
  if (hasContext && best.score > second.score) {
    return {
      ...base,
      status: "self_reported",
      start: best.start,
      end: best.end,
      snapshotHash: actualHash,
      needsRelocation: true,
      candidates,
      selector: buildSelector(anchor, best.start, best.end),
      reason: "通过上下文唯一消歧，请确认建议字节区间",
    };
  }
  return {
    ...base,
    status: "mismatch",
    snapshotHash: actualHash,
    needsRelocation: true,
    candidates,
    selector: buildSelector(anchor),
    reason: "原文存在多处等分匹配，拒绝默认选首处，请提供明确字节区间或更长上下文",
  };
}

export function summarizeVoucherStatus(
  vouchers: VoucherResult[] | undefined,
): VoucherStatus {
  if (!vouchers?.length) return "legacy";
  if (vouchers.some((v) => v.status === "mismatch")) return "mismatch";
  if (vouchers.some((v) => v.status === "missing_source"))
    return "missing_source";
  if (vouchers.every((v) => v.status === "verified")) return "verified";
  return "self_reported";
}
