import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import { companionFixture } from "./companion-fixture.ts";
import { join } from "node:path";
import { hash } from "../packages/domain/model.ts";
import {
  fresh,
  historyLimit,
  transact,
  processEvent,
} from "../apps/companion/policy.ts";
import { prune, loadLedger } from "../apps/companion/ledger.ts";
import {
  replaceJSON,
  secureDirectory,
  StateError,
} from "../apps/companion/storage.ts";

const root = companionFixture("halo-ledger-");
const dir = join(root, ".local", "state", "wanba-teahouse");
const url = "http://127.0.0.1:1",
  token = "test-only";
const file = join(dir, hash(url + "|t|" + token) + ".json");
function run(count = 1, base = url, offline = false, extra = {}, home = root) {
  const stub = offline ? 'throw Error("network")' : "return Response.json([])";
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      'import {homedir} from "node:os";if(homedir()!==process.env.HOME) throw Error("test home");globalThis.fetch=async()=>{' +
        stub +
        '};await import("./apps/companion/client.ts")',
    ],
    {
      env: {
        ...process.env,
        WB_URL: base,
        WB_TOKEN: token,
        WB_STATE_DIR: "",
        USERPROFILE: home,
        HOME: home,
      },
      input: (
        JSON.stringify({
          task: "t",
          milestone: "check",
          event: "gap",
          ...extra,
        }) + "\n"
      ).repeat(count),
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    },
  );
  assert.ifError(child.error);
  const rows = child.stdout.trim().split(/\r?\n/);
  assert.equal(rows.length, count, child.stderr);
  return {
    out: JSON.parse(rows[0]),
    warnings: child.stderr,
    code: child.status,
  };
}
try {
  assert.equal(run(1, "bad").out.state, "config_error");
  // Windows can supply a short profile component in TEMP. Exercise both
  // names on the same fixture without changing ACLs or enabling 8.3 names.
  if (process.platform === "win32") {
    const short = spawnSync(
      join(
        process.env.SystemRoot!,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:LEDGER_FIXTURE).ShortPath",
      ],
      {
        env: { ...process.env, LEDGER_FIXTURE: root },
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
      },
    );
    assert.equal(short.status, 0, short.stderr);
    const alias = short.stdout.trim();
    assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(root));
    const { out } = run(1, url, false, {}, alias);
    assert.equal(out.stored, "local", JSON.stringify(out));
  }
  const initial = run();
  assert.equal(initial.out.stored, "local", JSON.stringify(initial.out));
  assert.ok(fs.existsSync(file));
  assert.equal(run(1, url, true).out.state, "offline");
  const priorId = hash("legacy|acknowledge");
  const prior = {
    hash: hash("digest"),
    action: "acknowledge",
    state: "unknown",
  };
  for (const broken of [
    "{}",
    "{",
    JSON.stringify({
      receipts: { [priorId]: prior, [hash("invalid")]: null },
      done: ["notice"],
      gaps: { old: 2 },
    }),
  ]) {
    fs.writeFileSync(file, broken);
    const { code, warnings, out } = run(2);
    assert.equal(code, 0, warnings);
    assert.equal(out.stored, "local");
    assert.equal(warnings.match(/companion_state_repaired/g)?.length, 1);
    assert.ok(!warnings.includes(token) && !warnings.includes(root));
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(Object.keys(saved.local).length, 1);
    if (broken.includes("notice")) {
      assert.deepEqual(saved.done, ["notice"]);
      assert.equal(saved.gaps.old, 2);
      assert.equal(saved.receipts[priorId].hash, prior.hash);
      assert.ok(saved.receipts[priorId].at && saved.doneAt.notice);
      assert.ok(!saved.receipts[hash("invalid")]);
    } else assert.deepEqual(saved.receipts, {});
  }
  const payload = { id: "notice", action: "seen" };
  const repaired = loadLedger(file);
  const operations: string[] = [];
  const result = await transact(
    "acknowledge",
    payload,
    "slot",
    repaired.state,
    repaired.save,
    async (op) => {
      operations.push(op);
      return { state: "seen" };
    },
  );
  assert.deepEqual(result, { state: "unknown", reason: "unverified_payload" });
  assert.deepEqual(operations, ["request_status"]);

  const missed = await transact(
    "acknowledge",
    payload,
    "new",
    repaired.state,
    repaired.save,
    async (op) => {
      if (op === "request_status")
        throw Object.assign(Error("missing"), {
          status: 404,
          code: "unavailable",
        });
      assert.equal(op, "acknowledge");
      const disk = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.equal(disk.receipts[hash("new|acknowledge")].state, "unknown");
      return { state: "seen" };
    },
  );
  assert.equal(missed.state, "seen");
  const now = Date.now(),
    state = fresh();
  state.doneAt = {};
  state.receipts.prior = { ...prior, at: 1 };
  for (let i = 0; i < historyLimit + 2; i++) {
    const id = "id" + i,
      at = now - historyLimit + i;
    state.receipts[id] = { ...prior, state: "seen", at };
    state.done.push(id);
    state.doneAt[id] = at;
  }
  prune(state, now);
  assert.equal(Object.keys(state.receipts).length, historyLimit);
  assert.ok(state.receipts.prior && !state.receipts.id2 && state.receipts.id3);
  assert.equal(state.done.length, historyLimit);
  assert.equal(state.done[0], "id2");
  prune(state, now + 31 * 86400000);
  assert.deepEqual(Object.keys(state.receipts), ["prior"]);
  assert.deepEqual(state.done, []);
  assert.deepEqual(state.doneAt, {});
  for (let i = 1; i < historyLimit; i++) state.receipts["u" + i] = { ...prior };
  const full = await transact(
    "acknowledge",
    payload,
    "slot",
    state,
    () => assert.fail(),
    async () => assert.fail(),
  );
  assert.ok("reason" in full && full.reason === "ledger_full");
  await assert.rejects(
    processEvent(
      { task: "t", milestone: "check", event: "gap" },
      state,
      () => {
        throw new Error("save failed");
      },
      async (op) =>
        op === "work_board"
          ? { active: true, needs: [], due: [], matches: [] }
          : { state: "seen" },
      ["work_board", "request_status", "acknowledge"],
    ),
    /save failed/,
  );

  // A different claim at the same slot must not receive the old issue id.
  const abilities = [
    "work_board",
    "review_fit",
    "request_status",
    "checkout_knowledge",
  ];
  const calls: string[] = [];
  const checkout = async (
    selected: string,
    ledger: ReturnType<typeof loadLedger>,
  ) =>
    processEvent(
      {
        task: "t",
        milestone: "same",
        event: "gap",
        operation: "checkout_knowledge",
        selected,
        query: "query " + selected,
        checked: true,
        applicable: true,
      },
      ledger.state,
      ledger.save,
      async (op) => {
        calls.push(op);
        if (op === "work_board")
          return {
            active: true,
            needs: [],
            due: [],
            matches: [],
            autonomous: true,
            permissions: { automatic: true },
            settings: { enabled: abilities },
          };
        if (op === "review_fit") return { fit: "inspect" };
        return { state: "issued", id: "receiptA" };
      },
      abilities,
    );
  fs.writeFileSync(file, JSON.stringify(fresh()));
  const intact = loadLedger(file);
  assert.equal((await checkout("claimA", intact)).receipt.id, "receiptA");
  await assert.rejects(checkout("claimB", intact), /conflict/);
  fs.writeFileSync(file, "{}");
  assert.match(run().warnings, /companion_state_repaired/);
  calls.length = 0;
  const changed = await checkout("claimB", loadLedger(file));
  assert.deepEqual(changed.receipt, {
    state: "unknown",
    reason: "unverified_payload",
  });
  assert.deepEqual(calls, ["work_board", "review_fit", "request_status"]);

  const goodId = hash("good"),
    badId = hash("bad");
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...fresh(),
      receipts: {
        [goodId]: { ...prior, hash: hash("digest"), action: "reply" },
        [badId]: { ...prior, hash: hash("bad"), action: "typo_operation" },
      },
    }),
  );
  assert.equal(run(2).warnings.match(/companion_state_repaired/g)?.length, 1);
  const cleaned = loadLedger(file).state;
  assert.equal(cleaned.verifyFirst, true);
  assert.deepEqual(Object.keys(cleaned.receipts), [goodId]);
  assert.equal(cleaned.receipts[goodId].action, "reply");
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...fresh(),
      receipts: {
        [badId]: { ...prior, hash: hash("bad"), action: "typo_operation" },
      },
    }),
  );
  assert.match(run().warnings, /companion_state_repaired/);
  assert.equal((await checkout("claimB", loadLedger(file))).unconfirmed, 0);

  // A truncated request can never reconcile. Validate each half separately
  // and keep a real, valid pending operation available across restarts.
  for (const [id, digest] of [
    [badId.slice(1), prior.hash],
    [badId, prior.hash.slice(1)],
  ]) {
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...fresh(),
        receipts: {
          [goodId]: { ...prior, action: "reply" },
          [id]: { ...prior, action: "reply", hash: digest },
        },
      }),
    );
    assert.equal(run().warnings.match(/companion_state_repaired/g)?.length, 1);
    assert.doesNotMatch(run().warnings, /companion_state_repaired/);
    const ledger = loadLedger(file);
    assert.equal(ledger.state.verifyFirst, true);
    assert.deepEqual(Object.keys(ledger.state.receipts), [goodId]);
    const queried: string[] = [];
    const event = async () =>
      processEvent(
        { task: "t", event: "gap", milestone: "restart" },
        ledger.state,
        ledger.save,
        async (op, args) => {
          if (op === "work_board")
            return { active: true, needs: [], due: [], matches: [] };
          assert.equal(op, "request_status");
          queried.push(args.requestId);
          return { state: "accepted" };
        },
        ["work_board", "reply", "request_status"],
      );
    assert.equal((await event()).unconfirmed, 0);
    assert.deepEqual(queried, [goodId]);
    assert.equal(loadLedger(file).state.receipts[goodId].state, "accepted");
  }

  // Exercise real saves and a reload around the capacity boundary.
  const many = Array.from({ length: historyLimit }, (_, i) => String(i));
  const records = (value: unknown) =>
    Object.fromEntries(many.map((id) => [hash(id), value]));
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...fresh(),
      local: records("seek"),
      gaps: records(1),
      softGaps: records(Date.now() + 86400000),
      banned: records({ reason: "withdrawn", at: 1 }),
    }),
  );
  let ledger = loadLedger(file);
  for (let i = 0; i < 4; i++) {
    await processEvent(
      { task: "t", event: "gap", milestone: "m" + i },
      ledger.state,
      ledger.save,
      async () => assert.fail(),
      [],
    );
    ledger.state.gaps![hash("t|query" + i)] = 2;
    ledger.state.softGaps![hash("soft" + i)] = Date.now() + 86400000;
    ledger.state.banned!["claim" + i] = { reason: "broken", at: Date.now() };
    ledger.save();
    ledger = loadLedger(file);
    for (const map of [
      ledger.state.local,
      ledger.state.gaps,
      ledger.state.softGaps,
      ledger.state.banned,
    ])
      assert.equal(Object.keys(map!).length, historyLimit);
  }
  assert.equal(
    run(1, url, false, { query: "query0" }).out.reason,
    "plateau_pivot",
  );
  const guarded = {
    operation: "checkout_knowledge",
    checked: true,
    applicable: true,
    query: "query",
  };
  assert.equal(
    run(1, url, false, { ...guarded, selected: "claim0" }).out.reason,
    "circuit_broken",
  );
  assert.equal(
    run(1, url, false, { ...guarded, selected: hash("0") }).out.reason,
    "ledger_full",
  );
  fs.writeFileSync(file, JSON.stringify({ ...fresh(), gaps: records(2) }));
  assert.equal(
    run(1, url, false, { query: "brand new" }).out.reason,
    "ledger_full",
  );

  const bytes = fs.readFileSync(file);
  const fail = mock.method(fs, "renameSync", () => {
    throw Error("rename");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => replaceJSON(file, {}), StateError);
  } finally {
    fail.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.ok(!fs.readdirSync(dir).some((name) => name.endsWith(".new")));

  const external = join(root, "outside");
  fs.writeFileSync(external, "unchanged");
  for (const path of [
    file,
    file + ".sqlite",
    file + ".sqlite-journal",
    file + ".sqlite-wal",
    file + ".sqlite-shm",
  ]) {
    if (fs.existsSync(path)) fs.unlinkSync(path);
    if (process.platform === "win32") fs.linkSync(external, path);
    else fs.symlinkSync(external, path);
    const { out } = run();
    assert.equal(out.state, "state_error");
    assert.equal(
      out.diagnostic,
      process.platform === "win32" ? "file_type_or_links" : "reparse_point",
    );
    assert.ok(!JSON.stringify(out).includes(root));
    assert.equal(fs.readFileSync(external, "utf8"), "unchanged");
    fs.unlinkSync(path);
  }
  if (process.platform === "win32") {
    try {
      fs.symlinkSync(external, file, "file");
      const { out } = run();
      assert.equal(out.state, "state_error");
      assert.equal(out.diagnostic, "reparse_point");
      assert.equal(fs.readFileSync(external, "utf8"), "unchanged");
    } catch (e: any) {
      if (e.code !== "EPERM") throw e;
      console.log(
        "Windows file symlink skipped (EPERM), junction and hardlinks tested",
      );
    }
  }
  const alias = join(root, "alias");
  fs.symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => secureDirectory(join(alias, "nested"), []), StateError);
  assert.ok(!fs.existsSync(join(dir, "nested")));
  if (process.platform !== "win32")
    assert.throws(() => secureDirectory("/tmp", []), StateError);
  console.log(
    "Companion ledger repair, default directory, links, retention and persistence OK",
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
