import { z } from "zod";
import { taskCodeStatus, type RoomTaskCode } from "./room-task.ts";

// T03 (#135): immutable task artifacts (deliverables), handoff notes and
// explicit link sharing. Pure functions and Zod contracts only; no database,
// no network, no clock and no automatic fetching or uploading. The storage and
// transaction work lives in packages/db/room-artifact.ts.

export const artifactKinds = ["text", "link", "repo"] as const;
export type ArtifactKind = (typeof artifactKinds)[number];

export const artifactRefReasons = [
  "text_invalid",
  "local_path",
  "scheme_not_allowed",
  "credentials",
  "domain_not_allowed",
  "commit_invalid",
] as const;
export type ArtifactRefReason = (typeof artifactRefReasons)[number];

// Result codes: the task code set already carries ok/replayed/invalid and all
// business conflicts, so the artifact entry points share it and its HTTP map.
export type RoomArtifactCode = RoomTaskCode;
export const artifactCodeStatus = taskCodeStatus;

export type ArtifactHandoff = {
  ref: string;
  commitSha?: string;
  summary: string;
  verify: string;
  limits: string;
};

// Full stored contract of one immutable artifact version. `author_uid` comes
// from the session, never the request body; `created_at` from the database.
export type RoomArtifact = {
  id: string;
  taskId: string;
  attemptId: string;
  version: number;
  kind: ArtifactKind;
  ref: string;
  commitSha?: string;
  summary: string;
  verify: string;
  limits: string;
  authorUid: string;
  createdAtMs: number;
};

// Public projection. Metadata is visible to every room member who can read
// the task; the handoff block (ref/commit/summary/verify/limits) is only
// attached for authorized related parties and only while the author stays a
// valid non-observer member. `verification` is always the author's own
// attestation: the service never fetches or validates an external link and
// never reports `verified`.
export type RoomArtifactView = {
  artifactId: string;
  version: number;
  kind: ArtifactKind;
  attemptId: string;
  authorUid: string;
  createdAtMs: number;
  current: boolean;
  approved: boolean;
  verification: "author_attested";
  handoff?: ArtifactHandoff;
};

export type RoomArtifactResult = {
  code: RoomArtifactCode;
  replayed?: boolean;
  taskId?: string;
  artifactId?: string;
  artifactVersion?: number;
  artifact?: RoomArtifactView;
  artifacts?: RoomArtifactView[];
  field?: string;
  reason?: ArtifactRefReason;
  kind?: "artifact:share";
  share?: boolean;
  channel?: "feishu" | "web";
  seq?: number;
};

export type RoomArtifactList = {
  taskId: string;
  artifacts: RoomArtifactView[];
};

// ---------- Text helpers (Unicode code points, no NUL / lone surrogates) ----

function codePointCount(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return -1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return -1;
    }
    count++;
  }
  return count;
}

function boundedText(value: unknown, max: number): boolean {
  if (typeof value !== "string" || value.includes("\0")) return false;
  const length = codePointCount(value);
  if (length < 1 || length > max) return false;
  return codePointCount(value.trim()) >= 1;
}

const message = (label: string, max: number) =>
  `${label}须为 1–${max} 个 Unicode 码点，trim 后非空，禁止 NUL 与孤立代理码`;

const requestId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const uuid = z.uuid().transform((value) => value.toLowerCase());
const maxInt = 2147483647;

const artifactRefText = z.string().refine((value) => boundedText(value, 4000), {
  message: message("成果引用", 4000),
});
const artifactRefUrl = z.string().refine((value) => boundedText(value, 4000), {
  message: message("成果链接", 4000),
});
const artifactParagraph = z
  .string()
  .refine((value) => boundedText(value, 2000), {
    message: message("成果说明", 2000),
  });
const artifactCommitSha = z
  .string()
  .refine((value) => boundedText(value, 128), {
    message: message("提交标识", 128),
  });

const artifactCreateBase = {
  requestId,
  expectedVersion: z.int().min(1).max(maxInt),
  attemptId: uuid,
  summary: artifactParagraph,
  verify: artifactParagraph,
  limits: artifactParagraph,
};

// Strict create body: unknown keys are 400. The URL scheme/domain/credential
// and commit SHA policy is decided in the transaction (409 artifact_invalid)
// by validateArtifactRef so the reason/field can be reported.
export const artifactCreate = z.discriminatedUnion("kind", [
  z.strictObject({
    ...artifactCreateBase,
    kind: z.literal("text"),
    ref: artifactRefText,
    commitSha: artifactCommitSha.optional(),
  }),
  z.strictObject({
    ...artifactCreateBase,
    kind: z.literal("link"),
    ref: artifactRefUrl,
    commitSha: artifactCommitSha.optional(),
  }),
  z.strictObject({
    ...artifactCreateBase,
    kind: z.literal("repo"),
    ref: artifactRefUrl,
    commitSha: artifactCommitSha.optional(),
  }),
]);
export type ArtifactCreate = z.infer<typeof artifactCreate>;

const queryInteger = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.int().min(1).max(maxInt));

export const artifactListQuery = z.strictObject({
  version: queryInteger.optional(),
});
export type ArtifactListQuery = z.infer<typeof artifactListQuery>;

// Explicit confirmation is required to publish a link/repo artifact; any other
// value (including false or a string) is a 400.
export const artifactShare = z.strictObject({
  requestId,
  expectedVersion: z.int().min(1).max(maxInt),
  confirm: z.literal(true),
});
export type ArtifactShare = z.infer<typeof artifactShare>;

// ---------- Allowed external domains (fail-closed) -------------------------

const domainEntry =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63})$/;
const ipv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

// WB_ROOM_ARTIFACT_DOMAINS: comma-separated lowercase hostnames. Wildcards,
// IPs, localhost, schemes, ports and paths are ignored. Unset or all-invalid
// yields an empty list, which means only `text` artifacts are accepted.
export function artifactDomains(raw: string | undefined): string[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (entry.includes("*") || ipv4.test(entry)) continue;
    if (!domainEntry.test(entry)) continue;
    if (entry === "localhost" || entry.endsWith(".localhost")) continue;
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

// ---------- Reference validation (pure) -------------------------------------

export type ArtifactRefInput = {
  kind: ArtifactKind;
  ref: string;
  commitSha?: string;
  allowedDomains: readonly string[];
};

export type ArtifactRefCheck =
  | { ok: true; ref: string; commitSha?: string }
  | { ok: false; field: "ref" | "commitSha"; reason: ArtifactRefReason };

const commitShaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const credentialKey =
  /(?:^|[_-])(?:token|sig|signature|key|secret|password|passwd|pwd|auth|authorization|credential|credentials|apikey|api_key)(?:[_-]|$)/;

function credentialLike(value: string): boolean {
  const lower = value.toLowerCase();
  if (credentialKey.test(lower)) return true;
  if (lower.startsWith("x-amz-")) return true;
  if (
    /(?:bearer\s|basic\s|gh[pousr]_[a-z0-9]{8,}|akia[0-9a-z]{16}|sk-[a-z0-9]{16,})/.test(
      lower,
    )
  )
    return true;
  if (
    /(?:^|[&#?])(?:token|access_token|sig|signature|key|secret|password|passwd|pwd|auth|credential|x-amz-[a-z-]+)=/.test(
      lower,
    )
  )
    return true;
  return false;
}

function isLocalPath(ref: string): boolean {
  if (ref.startsWith("file:")) return true;
  if (ref.includes("\\")) return true;
  if (/^[A-Za-z]:/.test(ref)) return true;
  if (
    ref.startsWith("./") ||
    ref.startsWith("../") ||
    ref.startsWith("~/") ||
    ref === "~"
  )
    return true;
  if (ref.startsWith("/") && !ref.startsWith("//")) return true;
  return false;
}

const schemePattern = /^([A-Za-z][A-Za-z0-9+.-]*):/;

export function validateArtifactRef(input: ArtifactRefInput): ArtifactRefCheck {
  const { kind, ref, commitSha, allowedDomains } = input;
  if (kind === "text") {
    if (!boundedText(ref, 4000))
      return { ok: false, field: "ref", reason: "text_invalid" };
    if (commitSha !== undefined)
      return { ok: false, field: "commitSha", reason: "commit_invalid" };
    return { ok: true, ref };
  }
  if (typeof ref !== "string" || ref.includes("\0"))
    return { ok: false, field: "ref", reason: "text_invalid" };
  const length = codePointCount(ref);
  if (length < 1 || length > 2000)
    return { ok: false, field: "ref", reason: "text_invalid" };
  if (/[\s\u0000-\u001f\u007f]/.test(ref))
    return { ok: false, field: "ref", reason: "text_invalid" };
  if (isLocalPath(ref))
    return { ok: false, field: "ref", reason: "local_path" };
  if (ref.startsWith("//"))
    return { ok: false, field: "ref", reason: "scheme_not_allowed" };
  const scheme = schemePattern.exec(ref);
  if (!scheme || scheme[1].toLowerCase() !== "https")
    return { ok: false, field: "ref", reason: "scheme_not_allowed" };
  let url: URL;
  try {
    url = new URL(ref);
  } catch {
    return { ok: false, field: "ref", reason: "scheme_not_allowed" };
  }
  if (url.protocol !== "https:")
    return { ok: false, field: "ref", reason: "scheme_not_allowed" };
  if (url.username !== "" || url.password !== "")
    return { ok: false, field: "ref", reason: "credentials" };
  const host = url.hostname.toLowerCase();
  if (
    !host ||
    host.startsWith("[") ||
    host.startsWith(".") ||
    host.endsWith(".") ||
    ipv4.test(host) ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.includes(":")
  )
    return { ok: false, field: "ref", reason: "domain_not_allowed" };
  if (url.port !== "")
    return { ok: false, field: "ref", reason: "domain_not_allowed" };
  for (const [key, value] of url.searchParams.entries()) {
    if (credentialLike(key) || credentialLike(value))
      return { ok: false, field: "ref", reason: "credentials" };
  }
  if (url.hash.length > 1 && credentialLike(url.hash.slice(1)))
    return { ok: false, field: "ref", reason: "credentials" };
  if (url.href.toLowerCase().includes("token="))
    return { ok: false, field: "ref", reason: "credentials" };
  const allowed =
    allowedDomains.length > 0 &&
    allowedDomains.some(
      (domain) => host === domain || host.endsWith("." + domain),
    );
  if (!allowed)
    return { ok: false, field: "ref", reason: "domain_not_allowed" };
  if (commitSha !== undefined && typeof commitSha === "string") {
    const trimmed = commitSha.trim();
    if (kind === "link")
      return { ok: false, field: "commitSha", reason: "commit_invalid" };
    if (!commitShaPattern.test(trimmed.toLowerCase()))
      return { ok: false, field: "commitSha", reason: "commit_invalid" };
    return { ok: true, ref: url.href, commitSha: trimmed.toLowerCase() };
  }
  if (kind === "link") return { ok: true, ref: url.href };
  return { ok: false, field: "commitSha", reason: "commit_invalid" };
}

// ---------- Fixed templates (no links, no handoff text, no member names) -----

export function taskNoticeText(
  action: "submit" | "approve",
  version: number,
): string {
  return action === "submit"
    ? `任务交付已提交（第 ${version} 版）`
    : `任务交付已验收（第 ${version} 版）`;
}

export const ARTIFACT_SHARE_PREFIX = "【成果链接】";
export const ARTIFACT_SHARE_TEXT_MAX = 4096;

// Fixed public text written only after an explicit owner/reviewer confirmation
// on a link/repo artifact that is the task's current approved deliverable.
// Carries the normalized link (and commit SHA for repo) only: never summary,
// verify, limits, member names or the rest of the handoff note.
export function artifactShareText(input: {
  kind: "link" | "repo";
  ref: string;
  commitSha?: string;
  version: number;
}): string {
  const body =
    input.kind === "repo"
      ? `${input.ref} @ ${input.commitSha ?? ""}`
      : input.ref;
  return `${ARTIFACT_SHARE_PREFIX}第 ${input.version} 版 ${body}`;
}
