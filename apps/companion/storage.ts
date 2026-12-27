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

export class StateError extends Error {
  readonly diagnostic: string;
  constructor(
    message: "unsafe_path" | "storage",
    diagnostic: string = message,
  ) {
    super(message);
    this.diagnostic = diagnostic;
  }
}
function reject(diagnostic = "unsafe_path"): never {
  throw new StateError("unsafe_path", diagnostic);
}

export function storage<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof StateError) throw err;
    throw new StateError("storage");
  }
}

// Keep the helper independent of module discovery, profiles and account
// name resolution. Paths are data only. Return fixed codes, never raw
// PowerShell output, paths or security identifiers.
const aclRejection: Record<number, string> = {
  10: "reparse_point",
  11: "ancestor_owner",
  12: "private_owner",
  13: "acl_noncanonical",
  14: "acl_missing",
  15: "ancestor_access",
  16: "private_access",
  17: "acl_read",
};
const checkACL = String.raw`
$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
$sid = [Security.Principal.SecurityIdentifier]
$trusted = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,
  'S-1-5-18', 'S-1-5-32-544',
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
foreach ($entry in $env:WB_CHECK_PATHS.Split('|')) {
  $privatePath = $entry.StartsWith('1')
  $path = $entry.Substring(1)
  try {
    $attrs = [IO.File]::GetAttributes($path)
    if ($attrs -band [IO.FileAttributes]::ReparsePoint) { exit 10 }
    if ($attrs -band [IO.FileAttributes]::Directory) {
      $acl = [IO.Directory]::GetAccessControl($path)
    } else {
      $acl = [IO.File]::GetAccessControl($path)
    }
  } catch { exit 17 }
  $owner = $acl.GetOwner($sid).Value
  if ($privatePath -and $owner -ne $trusted[0] -and $owner -ne 'S-1-5-32-544') { exit 12 }
  if ($trusted -notcontains $owner) { exit 11 }
  if (!$acl.AreAccessRulesCanonical) { exit 13 }
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
  if ($null -eq $raw.DiscretionaryAcl) { exit 14 }
  foreach ($ace in $acl.GetAccessRules($true,$true,$sid)) {
    if ($ace.AccessControlType -ne 'Allow' -or $trusted -contains $ace.IdentityReference.Value) { continue }
    if (!$privatePath -and ($ace.PropagationFlags -band 2)) { continue }
    # DELETE, WRITE_DAC, WRITE_OWNER, DELETE_CHILD, attributes, generic write/all.
    $mask = 0x500D0150
    if ($privatePath) { $mask = $mask -bor 0x80000007 }
    if ([int]$ace.FileSystemRights -band $mask) {
      if ($privatePath) { exit 16 }
      exit 15
    }
  }
}
[Console]::WriteLine('safe')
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
      if (stat.isSymbolicLink()) reject("reparse_point");
      if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
        reject("file_type_or_links");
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
      // '|' is not permitted in Windows file names. Explicitly reject
      // it before encoding one privacy flag and path per entry.
      if (acl.some(({ path }) => path.includes("|"))) reject();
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
          timeout: 10000,
          env: {
            SystemRoot: process.env.SystemRoot,
            WB_CHECK_PATHS: acl
              .map((p) => (p.private ? "1" : "0") + p.path)
              .join("|"),
          },
        },
      );
      if (result.error)
        reject(
          "code" in result.error && result.error.code === "ETIMEDOUT"
            ? "acl_timeout"
            : "acl_launch",
        );
      if (result.status !== 0 || result.stdout.trim() !== "safe")
        reject(aclRejection[result.status ?? -1] ?? "acl_runtime");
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
