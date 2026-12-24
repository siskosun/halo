import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { skillRevision } from "../packages/domain/release.ts";

const sha256 = (buf: Buffer) =>
  createHash("sha256").update(buf.toString("utf8").replace(/\r\n/g, "\n")).digest("hex");
const versionOf = (raw: Buffer) =>
  raw.toString("utf8").match(/^ {2}version: "(\d{10})"\s*$/m)?.[1] || "";

const rawSkill = readFileSync(new URL("../skills/bitan/SKILL.md", import.meta.url));
const version = versionOf(rawSkill);
assert.match(version, /^\d{10}$/, "skills/bitan/SKILL.md 必须声明 10 位 metadata.version");
assert.equal(Number(version), skillRevision, "release.ts 解析的 skillRevision 与 SKILL.md 版本不一致");

const files: Record<string, Buffer> = {
  "SKILL.md": rawSkill,
  "agents/openai.yaml": readFileSync(new URL("../skills/bitan/agents/openai.yaml", import.meta.url)),
};

let baseline: { version: string; files: Record<string, string>; source: string };
try {
  const gitFile = (name: string) =>
    execFileSync("git", ["show", `HEAD:skills/bitan/${name}`], {
      stdio: ["ignore", "pipe", "ignore"],
    });
  const headSkill = gitFile("SKILL.md");
  baseline = {
    version: versionOf(headSkill),
    files: {
      "SKILL.md": sha256(headSkill),
      "agents/openai.yaml": sha256(gitFile("agents/openai.yaml")),
    },
    source: "git HEAD",
  };
} catch {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/bitan-skill-baseline.json", import.meta.url), "utf8"),
  ) as { version: string; files: Record<string, string> };
  baseline = { ...fixture, source: "fixture" };
}

const changed = Object.entries(files)
  .filter(([name, buf]) => baseline.files[name] !== sha256(buf))
  .map(([name]) => name);

if (changed.length > 0) {
  assert.ok(
    Number(version) > Number(baseline.version),
    `修改了技能文件（${changed.join(", ")}）但 metadata.version（${version}）未大于基线 ${baseline.version}（来源 ${baseline.source}）。请递增 SKILL.md 的 metadata.version`,
  );
}

console.log(
  `bitan skill version guard OK: version=${version}, baseline=${baseline.version} (${baseline.source}), changed=${changed.length}`,
);
