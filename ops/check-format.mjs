import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const baseline = JSON.parse(
  readFileSync(new URL("./format-baseline.json", import.meta.url), "utf8"),
);
const files = ["apps", "packages", "ops", "tests"].flatMap((root) =>
  readdirSync(root, { recursive: true })
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
    .map((file) => root + "/" + file.replaceAll("\\", "/")),
);
const pending = files.filter((file) => {
  if (!baseline[file]) return true;
  const content = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  return createHash("sha256").update(content).digest("hex") !== baseline[file];
});

const prettier = createRequire(import.meta.url).resolve(
  "prettier/bin/prettier.cjs",
);
for (let i = 0; i < pending.length; i += 100) {
  const { error, status } = spawnSync(
    process.execPath,
    [
      prettier,
      "--check",
      "--end-of-line",
      "auto",
      ...pending.slice(i, i + 100),
    ],
    { stdio: "inherit" },
  );
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}
