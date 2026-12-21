// 独立合成签发方。只接受一次性作业的受控字段，无应用凭据，无网络与文件写入。
import { sign, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const {
  job: j,
  key,
  now,
  issuer,
  keyVersion,
  fault,
} = JSON.parse(readFileSync(0, "utf8"));
const canonical = (x) =>
  x === null || typeof x !== "object"
    ? JSON.stringify(x)
    : Array.isArray(x)
      ? "[" + x.map(canonical).join(",") + "]"
      : "{" +
        Object.keys(x)
          .sort()
          .map((k) => JSON.stringify(k) + ":" + canonical(x[k]))
          .join(",") +
        "}";
const hash = (x) => createHash("sha256").update(x).digest("hex");
const old = (xs) => xs.filter((x) => x === "normal"),
  fixed = (xs) => xs.filter((x) => x === "normal" || x === "restart");
const assertions = (f) => [
  f(["restart"]).length === 1,
  f(["normal", "other"]).length === 1,
];
const before = assertions(old),
  after = assertions(fixed);
const records = [
  ["a", 1],
  ["b", 0],
  ["a", 1],
  ["mock", 1],
  ["c", 0],
  ["d", 0],
];
const clean = records.filter(([id]) => id !== "mock"),
  unique = new Map(clean);
const checks = {
  originalFailed: before.includes(false),
  sameCheck: fault !== "weak",
  regression: after.every(Boolean),
  before: before.length,
  after: fault === "weak" ? 1 : after.length,
  failures: after.filter((x) => !x).length,
  skipped: 0,
  denominator: unique.size,
  numerator: [...unique.values()].reduce((a, b) => a + b),
  recomputed:
    clean.filter(([id, v], i) => v && clean.findIndex(([k]) => id === k) === i)
      .length + (fault === "drift" ? 1 : 0),
  excluded: fault !== "leak",
  mature: fault !== "early",
  timezone: true,
  deduplicated: true,
  independent: true,
};
const receipt = {
  issuer,
  keyVersion,
  tenant: j.tenant,
  job: j.id,
  version: j.version,
  snapshot: j.snapshot,
  template: j.template,
  environment: j.environment,
  challenge: j.challenge,
  resource: j.resource,
  policy: j.policy,
  started: j.at,
  finished: now,
  expires: now + 3600000,
  exit: 0,
  script: hash(
    j.template === "repair-v1"
      ? "tea-check:restart:original-two-assertions-v1"
      : "tea-count:fixed-window:exclude-test:utc8-v1",
  ),
  output: hash(canonical(checks)),
  checks,
};
if (fault === "tenant") receipt.tenant = "other";
if (fault === "version") receipt.version = "older";
if (fault === "issuer") receipt.issuer = "unregistered";
process.stdout.write(
  JSON.stringify({
    body: receipt,
    signature: sign(null, Buffer.from(canonical(receipt)), key).toString(
      "base64url",
    ),
  }),
);
