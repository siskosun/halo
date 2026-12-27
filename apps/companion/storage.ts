import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  openSync,
  closeSync,
  writeFileSync,
  fsyncSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";

export class StateError extends Error {}
function reject(): never {
  throw new StateError("unsafe_path");
}

export function storage<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof StateError) throw err;
    throw new StateError("storage");
  }
}

// One ACL pass per transaction. Pass paths as data, never as shell syntax.
// Ancestors must prevent child replacement. The private directory and its
// files must also exclude other readers/writers, including inherited grants.
const checkACL = String.raw`
$ErrorActionPreference = 'Stop'
$paths = ConvertFrom-Json -InputObject $env:WB_CHECK_PATHS
$sid = [Security.Principal.SecurityIdentifier]
$trusted = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,
  'S-1-5-18', 'S-1-5-32-544',
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
foreach ($p in $paths) {
  if ([IO.File]::GetAttributes($p.path) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
  $acl = Get-Acl -LiteralPath $p.path
  $owner = $acl.GetOwner($sid).Value
  if ($trusted -notcontains $owner -or !$acl.AreAccessRulesCanonical) { exit 1 }
  if ($p.private -and $owner -ne $trusted[0] -and $owner -ne 'S-1-5-32-544') { exit 1 }
  $raw = New-Object Security.AccessControl.RawSecurityDescriptor($acl.GetSecurityDescriptorBinaryForm(),0)
  if ($null -eq $raw.DiscretionaryAcl) { exit 1 }
  foreach ($ace in $acl.GetAccessRules($true,$true,$sid)) {
    if ($ace.AccessControlType -ne 'Allow' -or $trusted -contains $ace.IdentityReference.Value) { continue }
    if (!$p.private -and ($ace.PropagationFlags -band 2)) { continue }
    # DELETE, WRITE_DAC, WRITE_OWNER, DELETE_CHILD, attributes, generic write/all.
    $mask = 0x500D0150
    if ($p.private) { $mask = $mask -bor 0x80000007 }
    if ([int]$ace.FileSystemRights -band $mask) { exit 1 }
  }
}
Write-Output 'safe'
`;

export function secureDirectory(dir: string, files: string[]) {
  storage(() => {
    const absolute = resolve(dir);
    const root = parse(absolute).root;
    const win = process.platform === "win32";
    if (absolute === root || (win && !/^[A-Za-z]:\\$/.test(root))) reject();
    const acl: { path: string; private: boolean }[] = [];
    function inspect(path: string, directory: boolean, privatePath: boolean) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return false;
      if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
        reject();
      if (win) acl.push({ path, private: privatePath });
      else {
        const uid = process.getuid!();
        if (stat.uid !== uid && (privatePath || stat.uid !== 0)) reject();
        if (privatePath) {
          if (stat.mode & (directory ? 0o077 : 0o022)) reject();
        } else if (stat.mode & 0o022 && !(stat.mode & 0o1000)) reject();
      }
      return true;
    }
    function verifyWindows() {
      if (!win) return;
      const result = spawnSync(
        join(
          process.env.SystemRoot!,
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        ["-NoProfile", "-NonInteractive", "-Command", checkACL],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 5000,
          env: {
            SystemRoot: process.env.SystemRoot,
            WB_CHECK_PATHS: JSON.stringify(acl),
          },
        },
      );
      if (result.status !== 0 || result.stdout.trim() !== "safe") reject();
    }
    const parts = [absolute];
    while (parts[0] !== root) parts.unshift(dirname(parts[0]));
    for (const path of parts) {
      if (inspect(path, true, path === absolute)) continue;
      verifyWindows();
      try {
        mkdirSync(path, { mode: 0o700 });
      } catch (err: any) {
        if (err.code !== "EEXIST") throw err;
      }
      if (!inspect(path, true, path === absolute)) reject();
    }
    let canonical = realpathSync.native(absolute);
    if (!win && canonical !== absolute) reject();
    // Windows expands short (8.3) profile names in TEMP. Accept a spelling
    // change only for the same directory at the same depth. Every original
    // component must still pass the ACL and reparse-point checks below.
    if (win && canonical.toLowerCase() !== absolute.toLowerCase()) {
      for (const path of parts.toReversed()) {
        if (
          basename(path).toLowerCase() !== basename(canonical).toLowerCase()
        ) {
          if (!/~[0-9]+(?:\.[^.]+)?$/.test(basename(path))) reject();
          const short = lstatSync(path, { bigint: true });
          const long = lstatSync(canonical, { bigint: true });
          if (
            !long.isDirectory() ||
            !short.ino ||
            short.dev !== long.dev ||
            short.ino !== long.ino
          )
            reject();
        }
        canonical = dirname(canonical);
      }
      if (canonical.toLowerCase() !== root.toLowerCase()) reject();
    }
    for (const path of files) inspect(path, false, true);
    verifyWindows();
  });
}

// Only ever remove a temporary file exclusively created by this invocation.
export function replaceJSON(file: string, value: unknown) {
  storage(() => {
    const tmp = file + "." + randomUUID() + ".new";
    const fd = openSync(tmp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify(value));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
    } catch (e) {
      unlinkSync(tmp);
      throw e;
    }
  });
}
