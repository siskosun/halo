import { redactSensitiveText, type Ctx, type Obj } from "./model.ts";

// Mask the entire cookie assignment before generic wb_ redaction can hide
// the key alone. Accept Cookie headers as well as quoted key/value pairs.
function maskSessions(text: string) {
  return text.replace(
    /\\*["']?wb_(?:session|lan_\d+)\\*["']?\s*[:=：]\s*\\*(?:"[^"]*"|'[^']*'|[^\s,;}\])]+)/gi,
    "[redacted]",
  );
}

// Targets are validated identifiers, including business IDs like wb_design.
// Only mask credential formats issued by the grant and OAuth handlers.
function auditTarget(target: string) {
  return maskSessions(target).replace(
    /(?:wb_grant-|wbo_(?:at|rt)_)[A-Za-z0-9_-]{12,}|(?:wbc|oar)_[A-Za-z0-9_-]{43}/g,
    "[redacted_token]",
  );
}

// Only copy identifiers and decisions. Inputs/outputs can contain grant tokens,
// article text, space descriptions and other material unrelated to the audit.
const SENSITIVE_ADMIN_OPS: Record<
  string,
  (b: Obj, out: Obj) => [string, string]
> = {
  traffic_decide: (b) => [b.employee, b.level],
  traffic_policy: (b) => [
    "traffic:config",
    Object.entries(b.limits)
      .map(([key, value]) => key + "=" + value)
      .join(","),
  ],
  withdraw_source: (b) => [b.id, "withdraw"],
  review: (b) => [b.id, b.decision],
  resolve: (b) => [b.id, b.decision],
  channels: (b, out) => [
    b.product,
    `moderate=${b.moderate},pauseAgents=${b.pauseAgents},pauseRelay=${b.pauseRelay},shareMode=${out.shareMode}`,
  ],
  configure_space: (b) => [b.id, b.action],
  freeze: (b) => [b.product, b.enabled ? "freeze" : "unfreeze"],
};

export function sensitiveAdminAction(
  c: Pick<Ctx, "now" | "uid" | "web">,
  op: string,
  b: Obj,
  out: Obj,
  requestHash: string,
) {
  if (out.previewOnly || !Object.hasOwn(SENSITIVE_ADMIN_OPS, op)) return;
  const [target, action] = SENSITIVE_ADMIN_OPS[op](b, out);
  return {
    id: "sa-" + requestHash,
    at: c.now,
    kind: "sensitive_admin_action",
    op,
    uid: c.uid,
    client: c.web ? "browser" : "agent",
    target: auditTarget(target),
    action,
    reason: Array.from(redactSensitiveText(maskSessions(b.reason || "")))
      .slice(0, 120)
      .join(""),
  };
}
export type AdminAction = NonNullable<ReturnType<typeof sensitiveAdminAction>>;
