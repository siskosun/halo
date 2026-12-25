import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { planFor } from "./verify-fast-plan.ts";

// Working tree changes (including staged, deleted and untracked files) or the
// last commit locally; a pull request compares against its base commit.
function changed() {
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
  const base = process.env.WB_VERIFY_BASE;
  if (base)
    return git("diff", "--name-only", "--no-renames", "-z", base + "...HEAD");
  const files = [
    ...git("diff", "--name-only", "--no-renames", "-z", "HEAD"),
    ...git("ls-files", "-z", "--others", "--exclude-standard"),
  ];
  return files.length
    ? files
    : git("show", "--format=", "--name-only", "--no-renames", "-z", "HEAD");
}
function main() {
  const cli = process.env.npm_execpath;
  if (!cli || !existsSync(cli)) throw new Error("请使用 npm run verify:fast");
  const { preview, steps } = planFor(process.argv.slice(2), changed);
  console.log("日常检查（发布仍需 verify:live）", steps.join(" → "));
  if (preview) return;
  for (const task of steps) {
    const result = spawnSync(process.execPath, [cli, "run", task], {
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}
main();
