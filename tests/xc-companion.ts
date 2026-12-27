import "./companion-ledger.ts";
import assert from "node:assert/strict";
import { hash } from "../packages/domain/model.ts";
import { processEvent, fresh } from "../apps/companion/policy.ts";
import { writeFileSync } from "node:fs";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  rmdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
const stateDir = mkdtempSync(join(tmpdir(), "wb-tea-check-"));
const claim = {
  id: "cx",
  product: "A",
  release: "R7",
  aliases: [],
  body: "苹果充值对账按北京时间自然日切天结算。",
  limits: "仅正式订单。",
  verify: "核对当期规则。",
};
const st = {
  policies: { A: { id: "A", releases: ["R7", "R8"] } },
  disputes: {},
};
const qs = [
  "苹果充值对账按什么结算时区以及订单去重键是什么？",
  "苹果充值对账按什么结算时区？",
];
const events = qs.map((query, i) => ({
  task: "t-test",
  milestone: "query-" + i,
  event: "gap",
  operation: "checkout_knowledge",
  checked: true,
  applicable: true,
  selected: "cx",
  query,
  payload: {},
  metrics: { interruptions: 1, minutes: 3 },
}));
const stub = `import {assess} from './packages/domain/fit.ts'
const calls=[]
globalThis.fetch=async(url,opts)=>{
  let op=url.pathname.split('/').at(-1)
  calls.push(op)
  let result
  if(op==='tools')result=['work_board','review_fit','checkout_knowledge','record_check','request_status']
  else if(op==='work_board')result={active:true,needs:[],due:[],matches:[],autonomous:true,permissions:{automatic:true},settings:{enabled:['checkout_knowledge','record_check']}}
  else if(op==='review_fit')result=JSON.parse(opts.body).id === 'cx-v2' ? {fit:'inspect'} : assess(JSON.parse(opts.body).query,${JSON.stringify(claim)},${JSON.stringify(st)})
  else if(op==='checkout_knowledge')result={state:'issued',issue_id:'demo'}
  else if(op==='record_check' && JSON.parse(opts.body).milestone==='denied') return Response.json({error:"forbidden"},{status:403})
  else if(op==='record_check')result={state:'recorded'}
  else throw Error('unexpected mock request')
  return Response.json(result)
}
await import('./apps/companion/client.ts')
console.log(JSON.stringify({calls}))`;
try {
  const replay = (ev: unknown[]) => {
    const res = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", stub],
      {
        env: {
          ...process.env,
          WB_URL: "http://127.0.0.1:1",
          WB_TOKEN: "mock-only",
          WB_STATE_DIR: stateDir,
        },
        input: ev.map((x) => JSON.stringify(x)).join("\n") + "\n",
        encoding: "utf8",
        timeout: 15000,
      },
    );
    if (res.status !== 0) throw Error(res.stderr);
    return res.stdout
      .trim()
      .split(/\r?\n/)
      .map((x) => JSON.parse(x));
  };

  const [a, trace] = replay([events[0]]);
  assert.deepEqual(a.missing, ["去重键"]);
  assert.equal(a.softGap, true);
  assert.deepEqual(trace.calls, [
    "tools",
    "work_board",
    "review_fit",
    "record_check",
  ]);
  const [dup, restart] = replay([events[0]]);
  assert.equal(dup.repeated, true);
  assert.ok(!restart.calls.includes("record_check"));
  const [short, full, again] = replay([
    events[1],
    { ...events[0], milestone: "new", selected: "cx-v2", newEvidence: true },
  ]);
  assert.equal(short.receipt.state, "issued");
  assert.equal(full.receipt.state, "issued");
  assert.equal(again.calls.filter((k: string) => k === "review_fit").length, 2);
  const files = readdirSync(stateDir);
  assert.ok(files.some((path) => /^[0-9a-f]{64}\.json$/.test(path)));
  for (const path of files) {
    const bytes = readFileSync(join(stateDir, path));
    for (const word of [
      "苹果充值",
      "mock-only",
      "去重键",
      "北京时间",
      "正式订单",
    ])
      assert.ok(!bytes.includes(Buffer.from(word)));
    if (/^[0-9a-f]{64}\.json\.sqlite$/.test(path)) continue;
    const local = JSON.parse(bytes.toString());
    assert.ok(
      Object.entries(local.softGaps).every(
        ([k, v]) => /^[a-f0-9]{64}$/.test(k) && Number.isFinite(v),
      ),
    );
  }
  const [blocked, recovered] = replay([
    { ...events[0], task: "denied-task", milestone: "denied" },
    { ...events[1], task: "denied-task" },
  ]);
  assert.equal(blocked.observation, "blocked");
  assert.equal(recovered.receipt.state, "issued");
  const file = join(
    stateDir,
    hash("http://127.0.0.1:1|t-test|mock-only") + ".json",
  );
  for (const reason of ["withdrawn", "http_409", "missing", "partial"]) {
    writeFileSync(
      file,
      JSON.stringify({ ...fresh(), banned: { cx: { reason, at: 1 } } }),
    );
    const [r, log] = replay(events.slice(1));
    if (reason === "partial") assert.equal(r.receipt.state, "issued");
    else {
      assert.equal(r.reason, "circuit_broken");
      assert.equal(log.calls.length, 0);
    }
  }
  for (const test of ["unknown", "revoked", "silent"]) {
    const state = fresh(),
      calls: string[] = [];
    if (test === "unknown")
      state.receipts["prior"] = {
        hash: "x",
        action: "record_check",
        state: "unknown",
      };
    const abilities = [
      "review_fit",
      "work_board",
      "request_status",
      "checkout_knowledge",
      ...(test === "revoked" ? [] : ["record_check"]),
    ];
    await processEvent(
      { ...events[0], routine: test === "silent" },
      state,
      () => {},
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
        if (op === "review_fit")
          return { fit: "gap", answerability: "partial", missing: ["去重键"] };
        return { state: "unknown" };
      },
      abilities,
    );
    assert.ok(
      !calls.includes("record_check") && !calls.includes("register_need"),
    );
    if (test === "silent") assert.equal(calls.length, 0);
  }
  console.log(
    "XC-007–010: restart, partial, hard/legacy stops, explicit observation, byte scan OK",
  );
} finally {
  for (const n of readdirSync(stateDir)) {
    const f = resolve(stateDir, n);
    if (
      dirname(f) === resolve(stateDir) &&
      /^[0-9a-f]{64}\.json(?:\.sqlite)?$/.test(n)
    )
      unlinkSync(f);
  }
  if (!readdirSync(stateDir).length) rmdirSync(stateDir);
}
