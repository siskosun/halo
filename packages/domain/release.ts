import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import { readFileSync } from "node:fs";
export const files = ["SKILL.md", "agents/openai.yaml"] as const;
export const rawSkill = readFileSync(
  new URL("../../skills/bitan/SKILL.md", import.meta.url),
);
export const skillFileSha256 = createHash("sha256")
  .update(rawSkill)
  .digest("hex");
// A monotonic skill revision can be compared without embedding a ZIP's own hash in it.
const metadata = rawSkill.toString("utf8").split(/^---\s*$/m)[1];
export const skillRevision = Number(metadata?.match(/^  version: "(\d{10})"\s*$/m)?.[1]);
if (!Number.isSafeInteger(skillRevision)) throw new Error("Missing Bitan metadata.version");

export const archive = Buffer.from(
  zipSync(
    Object.fromEntries(
      files.map((name) => [
        "bitan/" + name,
        name === "SKILL.md"
          ? rawSkill
          : readFileSync(new URL("../../skills/bitan/" + name, import.meta.url)),
      ]),
    ),
    { mtime: new Date(2020, 0, 1), level: 6 },
  ),
);
export const sha256 = createHash("sha256").update(archive).digest("hex");
export const version = sha256.slice(0, 12);

// Production releases are named release-<git SHA>. Local builds use a content fingerprint.
export const serverVersion =
  process.env.WB_RELEASE?.match(/^[a-f0-9]{7,40}$/i)?.[0] ??
  process.cwd().match(/release-([a-f0-9]{7,40})$/i)?.[1] ??
  createHash("sha256")
    .update(readFileSync(new URL("../contracts/actions.ts", import.meta.url)))
    .update(readFileSync(new URL("./service.ts", import.meta.url)))
    .digest("hex")
    .slice(0, 12);
