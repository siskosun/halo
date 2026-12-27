import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { secureDirectory, StateError } from "../apps/companion/storage.ts";

// Windows ignores the POSIX mode of mkdtemp. Create a new, protected
// directory in one operation. Never change an existing directory's ACL.
const createPrivate = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:LEDGER_FIXTURE
if ([IO.Directory]::Exists($path)) { exit 1 }
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
  $me, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
[void][IO.Directory]::CreateDirectory($path, $acl)
`;

export function companionFixture(prefix: string) {
  if (!/^[a-z-]+$/.test(prefix)) throw Error("Invalid fixture name");
  if (process.platform !== "win32") return mkdtempSync(join(tmpdir(), prefix));

  // A hosted runner's TEMP itself may allow other users to replace
  // children. In that case use the runner's own ephemeral profile.
  const parents = [tmpdir()];
  if (process.env.GITHUB_ACTIONS === "true") parents.push(homedir());
  const failures: string[] = [];
  for (const parent of parents) {
    const dir = join(parent, prefix + randomUUID());
    const result = spawnSync(
      join(
        process.env.SystemRoot!,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      ["-NoProfile", "-NonInteractive", "-Command", createPrivate],
      {
        env: { SystemRoot: process.env.SystemRoot, LEDGER_FIXTURE: dir },
        windowsHide: true,
        timeout: 15000,
      },
    );
    if (result.status !== 0)
      throw Error("Could not create private companion test directory");
    const start = Date.now();
    try {
      secureDirectory(dir, []);
      return dir;
    } catch (err) {
      failures.push(
        (err instanceof StateError ? err.diagnostic : "unexpected") +
          " (" +
          (Date.now() - start) +
          "ms)",
      );
      rmdirSync(dir);
    }
  }
  throw Error("Companion test directory checks failed: " + failures.join(", "));
}
