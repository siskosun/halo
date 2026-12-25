import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

// Cheap checks always run. Select only relevant integration checks for the
// working tree (including staged, deleted and untracked files) or a named area.
const suites = {
  unit: [],
  cards: ["test:cards"],
  web: ["build"],
  oauth: ["test:oauth"],
  directory: ["test:directory"],
  discovery: ["test:discovery"],
  search: ["test:search"],
  traffic: ["test:traffic"],
  review: ["test:review"],
} as const;
type Area = keyof typeof suites;
function areasFor(paths: string[]): Area[] {
  const areas = new Set<Area>();
  for (const path of paths) {
    if (/^apps\/web\/|^vite\.config\.|^tests\/(human-ui|grant-ui)\./.test(path))
      areas.add("web");
    if (
      /^(packages\/db\/|packages\/domain\/(records|model|service|community|knowledge|access|review|traffic|commons)\.ts|tests\/card-projection|migrations\/)/.test(
        path,
      )
    )
      areas.add("cards");
    if (
      /^(packages\/adapters\/(oauth|legacy-public)|apps\/server\/http|tests\/oauth)/.test(
        path,
      )
    )
      areas.add("oauth");
    if (
      /^(packages\/adapters\/identity|packages\/domain\/directory-status|apps\/worker\/main|tests\/directory-sync)/.test(
        path,
      )
    )
      areas.add("directory");
    if (
      /\/(discovery|bitan-status|legacy-public-read|release)\.ts$|^skills\/bitan\//.test(
        path,
      )
    )
      areas.add("discovery");
    if (/\/(chinese|search-guards)\.ts$/.test(path)) areas.add("search");
    if (/\/traffic\.ts$/.test(path)) areas.add("traffic");
    if (/\/(governance-review|governance)\.ts$/.test(path)) areas.add("review");
    if (/^packages\/domain\/review\.ts$/.test(path)) areas.add("review");
    if (/^packages\/contracts\//.test(path)) {
      areas.add("cards");
      areas.add("web");
    }
  }
  return [...areas];
}
function changed() {
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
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
  const args = process.argv.slice(2);
  const requested = args.filter((x) => x !== "--plan");
  const areas = requested.length ? requested : areasFor(changed());
  const steps = new Set(["typecheck", "test:p0:unit"]);
  for (const area of areas) {
    if (!Object.hasOwn(suites, area))
      throw new Error("可选模块 " + Object.keys(suites).join("、"));
    for (const task of suites[area as Area]) steps.add(task);
  }
  console.log("日常检查（发布仍需 verify:live）", [...steps].join(" → "));
  if (args.includes("--plan")) return;
  for (const task of steps) {
    const result = spawnSync(process.execPath, [cli, "run", task], {
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}
main();
