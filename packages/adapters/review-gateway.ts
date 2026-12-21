// 仅供受控执行器调用。社区 HTTP、MCP 和员工委托均没有回执签发/回调入口。
import { verify } from "node:crypto";
import { z } from "zod";
import type { Store } from "../db/store.ts";
import {
  type Item,
  canonical,
  hash,
  get,
  check,
  need,
  put,
  id,
  values,
} from "../domain/model.ts";
import {
  activePacket,
  digest,
  currentLease,
  currentRule,
} from "../domain/governance.ts";
import { scopeOf } from "../domain/routing.ts";
import {
  summarizeVoucherStatus,
  type VoucherResult,
} from "../domain/vouchers.ts";
const key = z.string().regex(/^[a-zA-Z0-9_.:-]{1,120}$/),
  number = z.number().int().nonnegative(),
  flag = z.boolean();
const checks = z.strictObject({
  originalFailed: flag,
  sameCheck: flag,
  regression: flag,
  before: number,
  after: number,
  skipped: number,
  failures: number,
  denominator: number,
  numerator: number,
  recomputed: number,
  excluded: flag,
  mature: flag,
  timezone: flag,
  deduplicated: flag,
  independent: flag,
});
export const receiptSchema = z.strictObject({
  tenant: key,
  job: key,
  issuer: key,
  keyVersion: key,
  challenge: key,
  template: key,
  version: key,
  snapshot: key,
  resource: key,
  script: key,
  environment: key,
  started: number,
  finished: number,
  expires: number,
  exit: number,
  policy: key,
  output: key,
  checks,
});
export const templateHash = (template: string) =>
  hash(
    template === "repair-v1"
      ? "tea-check:restart:original-two-assertions-v1"
      : "tea-count:fixed-window:exclude-test:utc8-v1",
  );
function classify(b: z.infer<typeof receiptSchema>) {
  const v = b.checks;
  if (b.exit || v.failures || v.skipped) return "failed";
  if (b.template === "repair-v1")
    return v.originalFailed &&
      v.sameCheck &&
      v.before === 2 &&
      v.after === 2 &&
      v.regression
      ? "passed"
      : "weakened";
  if (b.template === "metric-v1") {
    if (!v.mature) return "waiting";
    if (
      !v.denominator ||
      v.numerator > v.denominator ||
      !v.excluded ||
      !v.timezone ||
      !v.deduplicated ||
      !v.independent
    )
      return "incomplete";
    return v.numerator === v.recomputed ? "passed" : "conflict";
  }
  return "unknown";
}
export async function acceptReceipt(
  db: Store,
  body: unknown,
  signature: string,
) {
  const trust = db.flags.trustedReview;
  need(
    trust?.testOnly && trust.tenant === db.tenant && !db.flags.sourceCheck,
    "未启用隔离验证域",
    403,
  );
  const parsed = receiptSchema.safeParse(body);
  need(parsed.success);
  const b = parsed.data;
  need(
    b.issuer === trust.issuer &&
      b.keyVersion === trust.keyVersion &&
      b.tenant === db.tenant &&
      verify(
        null,
        Buffer.from(canonical(b)),
        trust.publicKey,
        Buffer.from(signature, "base64url"),
      ),
  );
  return db.tx("verified_result", (s) => {
    const j = get(s, "jobs", b.job),
      p = get(s, "packets", j.packet),
      r = currentRule(s, p, p.domain),
      l = get(s, "leases", j.lease);
    const now = db.flags.now?.() ?? Date.now(),
      prior = s.proofs[j.id];
    const checksum = digest(b);
    if (prior) {
      if (prior.checksum !== checksum) {
        put(s, "govEvents", {
          id: id("G"),
          job: j.id,
          at: now,
          state: "conflict",
        });
        return { state: "conflict", applied: false };
      }
      return { state: prior.state, applied: false };
    }
    const valid =
      j.tenant === db.tenant &&
      b.script === templateHash(j.template) &&
      b.output === digest(b.checks) &&
      b.environment === j.environment &&
      b.policy === j.policy &&
      b.version === j.version &&
      b.snapshot === j.snapshot &&
      b.resource === j.resource &&
      b.template === j.template &&
      b.challenge === j.challenge;
    const state = !valid
      ? "mismatch"
      : b.started < j.at ||
          b.finished < b.started ||
          b.finished > now ||
          b.expires <= now ||
          now >= j.deadline
        ? "late"
        : !activePacket(s, p, now) ||
            !currentLease(s, l, now) ||
            !r.executing ||
            !p.refs.every((k: string) => s.evidence[k]?.access !== false)
          ? "obsolete"
          : classify(b);
    if (["late", "obsolete", "mismatch"].includes(state)) {
      put(s, "govEvents", { id: id("G"), at: now, job: j.id, state, checksum });
      if (state !== "mismatch") j.state = state;
      return { state, applied: false };
    }
    j.state = state;
    put(s, "proofs", { id: j.id, ...b, at: now, checksum, signature, state });
    const x = s.claims[p.claim];
    if (
      state === "passed" &&
      r.mode === "limited" &&
      r.issuing &&
      !x.promote &&
      !x.parents.length &&
      !x.limitedInputs?.length &&
      x.refs.every((k: string) => !s.lineage[k]?.uses.length) &&
      ["method", "fact"].includes(x.kind)
    ) {
      const fact =
        j.template === "repair-v1"
          ? "固定构建 B 在隔离环境通过原检查与回归（2 项断言）。"
          : "截至固定快照，登记口径的观测值为 " +
            b.checks.numerator +
            " / " +
            b.checks.denominator +
            "。";
      const record = digest([p.id, j.template, p.policy]);
      if (!s.licenses[record])
        put(s, "licenses", {
          id: record,
          state: "limited",
          job: j.id,
          issuer: b.issuer,
          keyVersion: b.keyVersion,
          anchor: hash(trust.publicKey),
          at: now,
          expires: Math.min(b.expires, p.deadline, x.until ?? Infinity),
          packet: p.id,
          policy: p.policy,
          ...scopeOf(p),
          fact,
        });
    }
    if (["failed", "conflict", "weakened"].includes(state))
      p.state = "disputed";
    return { state, applied: true };
  });
}

export const voucherReceiptSchema = z.strictObject({
  tenant: key,
  template: z.literal("voucher-v1"),
  issuer: key,
  keyVersion: key,
  evidenceId: key,
  source: key,
  revision: key,
  snapshotHash: z.string().regex(/^[a-f0-9]{64}$/),
  unit: z.literal("utf8_bytes"),
  start: number,
  end: number,
  quoteHash: z.string().regex(/^[a-f0-9]{64}$/),
  verifiedAt: number,
  expires: number,
  matched: flag,
});

// Upgrade an upstream external_locator voucher from self_reported -> verified (or mismatch)
// strictly via an Ed25519-signed receipt from the trusted verification gateway.
export async function acceptVoucherReceipt(
  db: Store,
  body: unknown,
  signature: string,
) {
  const trust = db.flags.trustedReview;
  need(
    trust?.testOnly && trust.tenant === db.tenant && !db.flags.sourceCheck,
    "未启用隔离验证域",
    403,
  );
  const parsed = voucherReceiptSchema.safeParse(body);
  need(parsed.success, "凭证回执格式有误", 400);
  const b = parsed.data;
  check(b.end > b.start, "字节区间不合法");
  need(
    b.issuer === trust.issuer &&
      b.keyVersion === trust.keyVersion &&
      b.tenant === db.tenant &&
      verify(
        null,
        Buffer.from(canonical(b)),
        trust.publicKey,
        Buffer.from(signature, "base64url"),
      ),
    "凭证回执验签失败",
    403,
  );
  return db.tx("verified_voucher", (s) => {
    const now = db.flags.now?.() ?? Date.now();
    const e = get(s, "evidence", b.evidenceId);
    const proofId =
      "voucher-" +
      digest([b.evidenceId, b.snapshotHash, b.start, b.end, b.quoteHash]);
    const checksum = digest(b);
    const prior = s.proofs[proofId];
    if (prior) {
      if (prior.checksum !== checksum) {
        put(s, "govEvents", {
          id: id("G"),
          evidence: e.id,
          at: now,
          state: "conflict",
        });
        return { state: "conflict", applied: false };
      }
      return { state: prior.state, applied: false };
    }
    if (b.expires <= now || b.verifiedAt > now) {
      put(s, "govEvents", {
        id: id("G"),
        evidence: e.id,
        at: now,
        state: "late",
        checksum,
      });
      return { state: "late", applied: false };
    }
    if (!e.live || e.source !== b.source || e.revision !== b.revision) {
      put(s, "govEvents", {
        id: id("G"),
        evidence: e.id,
        at: now,
        state: "mismatch",
        checksum,
      });
      return { state: "mismatch", applied: false };
    }
    const nextStatus = b.matched ? ("verified" as const) : ("mismatch" as const);
    const list: VoucherResult[] = Array.isArray(e.vouchers)
      ? [...(e.vouchers as VoucherResult[])]
      : [];
    const idx = list.findIndex(
      (v) =>
        v.tier === "external_locator" &&
        v.quoteHash === b.quoteHash &&
        (v.start === undefined || v.start === b.start) &&
        (v.end === undefined || v.end === b.end),
    );
    if (idx >= 0) {
      list[idx] = {
        ...list[idx],
        status: nextStatus,
        start: b.start,
        end: b.end,
        snapshotHash: b.snapshotHash,
        semanticVerified: false,
        checkedAt: now,
        checkedBy: b.issuer,
        reason: b.matched
          ? "已通过独立网关原域字节核验（仍不代表语义推论成立）"
          : "原域独立核验结果不符",
      };
    } else {
      list.push({
        tier: "external_locator",
        status: nextStatus,
        unit: "utf8_bytes",
        evidenceId: e.id,
        start: b.start,
        end: b.end,
        snapshotHash: b.snapshotHash,
        quoteHash: b.quoteHash,
        semanticVerified: false,
        checkedAt: now,
        checkedBy: b.issuer,
        reason: b.matched
          ? "已通过独立网关原域字节核验（仍不代表语义推论成立）"
          : "原域独立核验结果不符",
      });
    }
    e.vouchers = list;
    e.voucherStatus = summarizeVoucherStatus(list);
    put(s, "proofs", {
      id: proofId,
      ...b,
      at: now,
      checksum,
      signature,
      state: nextStatus,
    });
    return { state: nextStatus, voucherStatus: e.voucherStatus, applied: true };
  });
}
