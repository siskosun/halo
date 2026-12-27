import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { sandbox } from "./sandbox.ts";
import { resolve } from "node:path";
import { acceptReceipt } from "../packages/adapters/review-gateway.ts";
import { quality, type Sample } from "../packages/domain/audit-quality.ts";
import { defaults, govTools } from "../packages/contracts/governance.ts";
import { blank, values, type Obj } from "../packages/domain/model.ts";
import { Store } from "../packages/db/store.ts";
import { tick } from "../apps/worker/main.ts";
import { budget } from "../packages/domain/review.ts";
import { localDay } from "../packages/domain/routing.ts";

{
  const st = blank();
  const monday = Date.parse("2026-12-28T00:00:00+08:00"),
    eight = Date.parse("2026-12-28T08:00:00+08:00"),
    tuesday = Date.parse("2026-12-29T00:00:00+08:00");
  const cap = (at: number) => budget(st, "A", at);
  const slot = 2974; // 旧版周一 08:00 之后的周编号
  assert.equal(cap(monday - 1).slot, slot - 1);
  assert.equal(cap(monday).slot, slot);
  assert.equal(cap(eight - 1).slot, slot);
  assert.equal(cap(eight).slot, slot);
  assert.equal(localDay(tuesday), localDay(tuesday - 1) + 1);
  assert.equal(cap(tuesday).slot, cap(tuesday - 1).slot);

  const row = { product: "A", op: "review", slot };
  st.audit = {
    old: { ...row, id: "old", at: monday, slot: slot - 1, minutes: 2 },
    current: { ...row, id: "current", at: monday + 1, minutes: 3 },
    prior: { ...row, id: "prior", at: monday - 7 * 86400000, minutes: 31 },
    missing: { ...row, id: "missing", minutes: 5 },
    invalid: { ...row, id: "invalid", at: null, minutes: 7 },
    other: { ...row, id: "other", at: monday, product: "B", minutes: 19 },
    skip: { ...row, id: "skip", at: monday, op: "other", minutes: 23 },
  };
  assert.equal(cap(eight - 1).used, 17);
  assert.equal(cap(eight).used, 17);
  assert.equal(cap(eight).remaining, 600 - 30 - 17);
  assert.equal(st.audit.old.slot, slot - 1);
}

const s = await sandbox(),
  {
    api: a,
    db,
    flags,
    change,
    read,
    seedData: { common, claim, e1, e2, r8, topic },
  } = s;
const task = (u: string) => u + "-A-R7",
  reason = "按本轮固定条件核对材料",
  owner = task("lead"),
  checklist = ["source", "scope", "support", "counter"];
const eq: typeof assert.equal = assert.equal,
  ok: typeof assert.ok = assert.ok,
  deny = (p: Promise<unknown>) =>
    assert.rejects(p, (e: any) =>
      [400, 401, 403, 404, 409, 422, 503].includes(e.status),
    );
const pair = generateKeyPairSync("ed25519"),
  issuer = "lab",
  keyVersion = "test-1";
const trust = {
  tenant: db.tenant,
  issuer,
  keyVersion,
  testOnly: true as const,
  publicKey: String(pair.publicKey.export({ type: "spki", format: "pem" })),
};
const cfg = (mode = "shadow", domain = "repair", extra: Obj = {}) =>
  a("lead", "configure_review", {
    ...defaults,
    mode,
    domain,
    task: owner,
    issuing: mode === "limited",
    using: mode === "limited",
    reason,
    ...extra,
  });
const prefs = (u: string, x: Obj = {}) =>
  a(u, "review_participation", {
    task: task(u),
    domains: ["repair", "general", "metric"],
    enabled: true,
    agent: "audit",
    model: "m1",
    tools: ["fixed"],
    until: Date.now() + 7200000,
    daily: 12,
    concurrent: 3,
    ...x,
  });
const evidence = async (u: string, source: string, x: Obj = {}) =>
  (
    await a(u, "evidence", {
      task: task(u),
      source,
      run: source,
      locator: "复测批次第一行",
      revision: "1",
      body: "原始构建测试记录",
      ...x,
    })
  ).id as string;
const propose = async (domain = "repair", x: Obj = {}) =>
  a("dev", "propose", {
    ...common,
    refs: [e1],
    kind: "method",
    domain,
    body: "指定构建使用原检查复测异常退出。",
    ...x,
  });
const offers = (u = "qa") => a(u, "review_offers", { task: task(u) });
const take = (id: string, u = "qa", x: Obj = {}) =>
  a(u, "take_review", {
    task: task(u),
    id,
    reason,
    direction: "复现",
    action: "take",
    ...x,
  });
const op = (id: string, u = "qa", x: Obj = {}) =>
  a(u, "submit_opinion", {
    id,
    task: task(u),
    checks: checklist,
    refs: [e1],
    verdict: "support",
    method: "原构建独立复测",
    scope: "仅适用本构建",
    counter: "未观察到反向材料",
    unknown: "不能推断其他设备",
    advice: "候选保持待验",
    ...x,
  });
const audit = () => a("lead", "review_audit", { task: owner });
const review = (id: string, extra: Obj = {}) =>
  a("lead", "review", {
    id,
    decision: "approve",
    reason,
    neutralTitle: "原构建验证范围",
    scenario: "设备退出复测",
    ...extra,
  });
const packet = (id: string, u = "qa") =>
  a(u, "review_packet", { id, task: task(u) });
const open = (id: string, x: Obj = {}) =>
  a("lead", "open_review", { id, task: owner, domain: "repair", reason, ...x });
const setup = async (
  mode = "shadow",
  domain = "repair",
  x: Obj = {},
  props: Obj = {},
) => {
  await cfg(mode, domain, x);
  await prefs("qa");
  const proposal = await propose(domain, props);
  const p = (await offers())[0];
  ok(p);
  await take(p.id);
  return { p: p.id, c: proposal.id };
};
const job = (id: string, domain = "repair") =>
  a("qa", "request_check", {
    id,
    task: task("qa"),
    resource: domain === "repair" ? "build-pair" : "snapshot-pair",
  });
const sign = async (id: string, fault = "") => {
  const job = await read((st) => st.jobs[id]);
  const runner = resolve("tests/isolated-runner.mjs");
  return JSON.parse(
    execFileSync(
      process.execPath,
      ["--permission", "--allow-fs-read=" + runner, runner],
      {
        env: {},
        windowsHide: true,
        timeout: 10000,
        encoding: "utf8",
        input: JSON.stringify({
          job,
          key: pair.privateKey.export({ type: "pkcs8", format: "pem" }),
          now: flags.now?.() ?? Date.now(),
          issuer,
          keyVersion,
          fault,
        }),
      },
    ),
  );
};
const push = (data: Obj) => acceptReceipt(db, data.body, data.signature),
  search = (u = "ops") => a(u, "limited_search", { task: task(u) });
const use = (id: string) =>
  a("ops", "limited_use", { task: task("ops"), id, purpose: "verify" });
const bind = (id: string, version = "d1") =>
  a("ops", "bind_limited", {
    task: task("ops"),
    id,
    purpose: "verify",
    artifact: "draft",
    version,
  });
const ready = async (domain = "repair", fault = "", props: Obj = {}) => {
  const x = await setup("limited", domain, {}, props);
  const j = await job(x.p, domain);
  const receipt = await sign(j.id, fault);
  const out = await push(receipt);
  return { ...x, j, receipt, out };
};
const decide = (id: string, action: string, extra: Obj = {}, u = "lead") =>
  a(u, "decide_review", {
    task: task(u),
    id,
    action,
    reason,
    verdict: "unknown",
    ...extra,
  });
const token = async (u: string, abilities = Object.keys(govTools)) =>
  (
    await a(u, "delegate", {
      task: task(u),
      agent: "audit",
      abilities: [...abilities, "request_status"],
      expires: Date.now() + 180000,
    })
  ).token;
const results: Obj[] = [];
async function test(n: number, name: string, fn: () => Promise<void>) {
  await s.reset();
  flags.trustedReview = { ...trust };
  const start = performance.now(),
    id = "GOV-" + String(n).padStart(3, "0");
  let error;
  try {
    await fn();
  } catch (e: any) {
    error = e.stack;
    console.error(id, "FAIL", error?.split("\n").slice(0, 7).join("\n"));
  }
  const trace = s
    .trace()
    .map(({ method, op, value }) => ({
      method: method.split(":")[0],
      op,
      state: value?.status ?? value?.code ?? value?.out?.state ?? "ok",
    }));
  results.push({
    id,
    name,
    passed: !error,
    ms: Math.round(performance.now() - start),
    trace,
    error,
  });
  if (!error) console.log(id, "OK", name);
}
try {
  await test(1, "默认关闭且原委托无新增权限", async () => {
    const x = await propose();
    eq((await offers()).length, 0);
    eq(await read((st) => values(st.packets).length), 0);
    const key = await token("qa", ["inbox"]);
    ok(
      (await s.http(key, "review_offers", { task: task("qa") })).status >= 400,
    );
    await review(x.id);
    eq(await read((st) => st.claims[x.id].state), "active");
  });
  await test(2, "换代理或客户端不能自审", async () => {
    const { p, c } = await setup();
    await prefs("dev");
    for (let i = 0; i < 2; i++) {
      const k = await token("dev");
      eq(
        (await s.http(k, "review_offers", { task: task("dev") })).body.length,
        0,
      );
      ok(
        (await s.http(k, "review", { id: c, reason, decision: "approve" }))
          .status >= 400,
      );
    }
    await deny(take(p, "dev"));
    await deny(
      a("lead", "review", { id: c, reason, decision: "approve" }, false),
    );
  });
  await test(3, "事实、归因与行动分开，只允许固定模板的统计值", async () => {
    const r = await ready("metric", "", { kind: "fact" });
    eq(r.out.state, "passed");
    const x = await propose("general", {
      kind: "recommendation",
      body: "建议回退原版本。",
    });
    const y = await propose("general", {
      kind: "cause",
      body: "改版会引起下降。",
      counter: "未控制其他竞争解释",
    });
    const list = await search();
    eq(list.length, 1);
    ok(list[0].fact.includes("1 / 4"));
    for (const k of [x.id, y.id])
      eq(await read((st) => st.claims[k].state), "pending");
  });
  await test(4, "伪装为事实的因果正文不进入模板", async () => {
    await ready("metric", "", {
      kind: "fact",
      body: "改版导致下降，应当立即回退。",
    });
    const rows = await search();
    eq(rows.length, 1);
    ok(!/改版|导致|回退/.test(JSON.stringify(rows)));
    ok(rows[0].can_cite === false);
  });
  await test(5, "五次转载记录贡献但同根", async () => {
    const refs = await Promise.all(
      ["qa", "ops", "analyst", "new", "lead"].map((u) =>
        evidence(u, "copy-" + u, { origin: e1 }),
      ),
    );
    eq(
      new Set(await read((st) => refs.map((k) => st.evidence[k].root))).size,
      1,
    );
    eq(
      await read((st) => new Set(refs.map((k) => st.evidence[k].owner)).size),
      5,
    );
  });
  await test(6, "循环与缺根不构成独立证明", async () => {
    const u = await evidence("ops", "derived-u"),
      v = await evidence("ops", "derived-v");
    const link = (id: string, inputs: string[]) =>
      a("ops", "record_lineage", {
        task: task("ops"),
        id,
        inputs,
        uses: [],
        version: "1",
      });
    await link(u, [v]);
    await deny(link(v, [u]));
    await deny(link(v, []));
    await deny(link(v, ["absent"]));
  });
  await test(7, "一次性结果留任务，复用候选与核验单分别去重", async () => {
    await evidence("ops", "one-off");
    eq(await read((st) => values(st.packets).length), 0);
    const { c, p } = await setup();
    eq((await open(c)).id, p);
    eq((await open(c)).id, p);
    eq((await audit()).length, 1);
  });
  await test(8, "首轮新增意见和材料不可侧读", async () => {
    const { p } = await setup("shadow", "repair", { slots: 2 });
    await prefs("analyst");
    await take(p, "analyst", { direction: "核对来源" });
    const ref = await evidence("qa", "not-shared");
    await op(p, "qa", { refs: [ref], advice: "独立审查隐藏词" });
    const x = await packet(p, "analyst");
    ok(x.title && x.checks.length);
    ok(
      !JSON.stringify(x).includes(ref) && !JSON.stringify(x).includes("隐藏词"),
    );
    eq((await audit())[0].opinions.length, 0);
  });
  await test(9, "新证据开启下一轮，旧意见锁定", async () => {
    const { p, c } = await setup();
    const ref = await evidence("qa", "counter");
    await op(p, "qa", { refs: [ref], verdict: "refute" });
    await deny(op(p));
    const next = await open(c, { refs: [ref], restart: true });
    ok(next.id !== p);
    eq(await read((st) => st.packets[next.id].round), 2);
    eq(await read((st) => values(st.opinions).length), 1);
    await deny(packet(p));
  });
  await test(10, "多账号一致意见不放行，反证冻结对应许可", async () => {
    const { p, c } = await ready();
    eq((await search()).length, 1);
    const ref = await evidence("qa", "bad");
    await op(p, "qa", { verdict: "refute", refs: [ref] });
    eq((await search()).length, 0);
    eq(await read((st) => st.claims[c].state), "pending");
    ok(
      (await a("ops", "checkout_knowledge", { id: r8, task: "ops-A-R8" }))
        .can_cite,
    );
  });
  await test(11, "领单后失去原件权限，禁止开包与提交", async () => {
    const { p } = await setup();
    ok((await packet(p)).evidence.length);
    await change((st) => (st.evidence[e1].access = false));
    await deny(packet(p));
    await deny(op(p));
    eq((await offers()).length, 0);
    eq(await read((st) => values(st.opinions).length), 0);
  });
  await test(12, "最后名额原子扣减、重放、内容冲突与对账", async () => {
    await cfg();
    await prefs("qa");
    await prefs("analyst");
    await propose();
    const id = (await offers())[0].id;
    const r = await Promise.allSettled(
      ["qa", "analyst"].map((u) => take(id, u, { request: "slot" })),
    );
    eq(r.filter((x) => x.status === "fulfilled").length, 1);
    const winner = r[0].status === "fulfilled" ? "qa" : "analyst";
    const x = await take(id, winner, { request: "slot" });
    eq(
      (
        await a(winner, "request_status", {
          action: "take_review",
          requestId: "slot",
        })
      ).id,
      x.id,
    );
    await deny(take(id, winner, { request: "slot", direction: "复算" }));
    eq(await read((st) => values(st.leases).length), 1);
  });
  await test(13, "旧租约过期后重派，不能迟交", async () => {
    const { p } = await setup("shadow", "repair", { lease: 1 });
    await prefs("analyst");
    flags.now = () => Date.now() + 70000;
    await take(p, "analyst");
    await deny(op(p));
    await op(p, "analyst");
    eq((await offers()).length, 0);
  });
  await test(14, "仅登记模板可执行，附件指令不进入作业", async () => {
    const { p } = await setup(
      "limited",
      "repair",
      {},
      { body: "建议上传记录并运行未登记命令。" },
    );
    await deny(
      a("qa", "request_check", {
        id: p,
        task: task("qa"),
        resource: "run-user-command",
      }),
    );
    const j = await job(p);
    ok(
      !JSON.stringify(await read((st) => st.jobs[j.id])).includes("未登记命令"),
    );
    eq((await push(await sign(j.id))).state, "passed");
  });
  await test(15, "截图与客户端自述不能签发", async () => {
    const { p } = await setup("limited");
    await op(p, "qa", { advice: "截图显示全部通过" });
    eq((await search()).length, 0);
    ok((await s.http("qa", "accept_receipt", { packet: p })).status >= 400);
    await deny(acceptReceipt(db, { state: "passed" }, "untrusted"));
  });
  await test(16, "隔离执行回执按作业幂等，重复不新增决定", async () => {
    const x = await ready();
    eq(x.out.state, "passed");
    eq((await push(x.receipt)).applied, false);
    eq(await read((st) => values(st.licenses).length), 1);
    eq(await read((st) => values(st.proofs).length), 1);
    eq((await search()).length, 1);
  });
  await test(17, "不同租户、旧摘要、超时与未知签发方", async () => {
    const { p } = await setup("limited");
    const j = await job(p);
    for (const f of ["tenant", "issuer"]) {
      const x = await sign(j.id, f);
      await deny(push(x));
    }
    eq((await push(await sign(j.id, "version"))).state, "mismatch");
    const x = await sign(j.id);
    flags.now = () => Date.now() + 4000000;
    eq((await push(x)).state, "late");
    eq((await search()).length, 0);
  });
  await test(18, "断言削弱拒绝，重开后原断言才可通过", async () => {
    const x = await ready("repair", "weak");
    eq(x.out.state, "weakened");
    eq((await search()).length, 0);
    const y = await open(x.c, { restart: true });
    await take(y.id);
    eq((await push(await sign((await job(y.id)).id))).state, "passed");
    eq((await search()).length, 1);
  });
  await test(19, "结果相同但未排除测试账号", async () => {
    eq((await ready("metric", "leak")).out.state, "incomplete");
    eq((await search()).length, 0);
  });
  await test(20, "超差待复核，窗口未成熟待回访", async () => {
    const x = await ready("metric", "drift");
    eq(x.out.state, "conflict");
    const y = await open(x.c, { restart: true, domain: "metric" });
    await take(y.id);
    eq(
      (await push(await sign((await job(y.id, "metric")).id, "early"))).state,
      "waiting",
    );
    eq((await search()).length, 0);
  });

  await test(21, "限定使用号与正式引用完全分离", async () => {
    const { c } = await ready();
    const x = (await search())[0];
    const u = await use(x.id);
    ok(u.can_use_limited && !u.can_cite && !u.issue_id);
    eq((await bind(u.use_id)).can_cite, false);
    await deny(a("ops", "cite", { task: task("ops"), id: u.use_id }));
    ok(
      !(await a("ops", "search_knowledge", { task: task("ops") })).some(
        (x: Obj) => x.id === c,
      ),
    );
    eq(await read((st) => st.limitedUses[u.use_id].artifacts[0].limited), true);
  });
  await test(22, "限定关键依赖不能转正，独立新版本须重审", async () => {
    await ready();
    const u = await use((await search("dev"))[0].id).catch(() => null);
    ok(u);
    const x = await a("ops", "propose", {
      ...common,
      task: task("ops"),
      limitedInputs: [u.use_id],
      body: "基于本次暂用结果的待验主张。",
    });
    await deny(review(x.id));
    const ref = await evidence("ops", "standalone");
    const y = await a("ops", "propose", {
      ...common,
      task: task("ops"),
      refs: [ref],
      body: "本次独立原件可以核实。",
    });
    eq(y.state, "pending");
    await review(y.id);
    eq(await read((st) => st.claims[y.id].state), "active");
  });
  await test(23, "读后策略变更使旧提交和作业失效", async () => {
    const { p } = await setup("limited");
    const j = await job(p);
    await packet(p);
    const sig = await sign(j.id);
    await cfg("shadow");
    await deny(op(p));
    eq((await push(sig)).state, "obsolete");
    eq((await search()).length, 0);
  });
  await test(24, "后台未运行也须即时检查有效期与策略", async () => {
    await ready();
    const x = (await search())[0];
    const u = await use(x.id);
    flags.now = () => Date.now() + 3700000;
    eq((await search()).length, 0);
    await deny(bind(u.use_id));
    ok(await read((st) => !!st.proofs[st.licenses[x.id].job]));
    eq(
      (await a("ops", "review_preferences", { task: task("ops") })).uses[0]
        .valid,
      false,
    );
  });
  await test(25, "撤回只影响对应草稿与版本，保留修订凭据", async () => {
    await ready();
    const u = await use((await search())[0].id);
    await bind(u.use_id);
    await a("dev", "withdraw_source", { id: e1, reason });
    for (let j = 0; j < 2; j++) await tick(db);
    await deny(bind(u.use_id, "d2"));
    ok(
      (await a("ops", "checkout_knowledge", { task: "ops-A-R8", id: r8 }))
        .can_cite,
    );
    const rows = (await a("ops", "review_preferences", { task: task("ops") }))
      .uses;
    eq(rows.length, 1);
    ok(!rows[0].valid);
    eq(rows[0].state, "used");
    await a("ops", "close_limited", {
      task: task("ops"),
      id: u.use_id,
      action: "corrected",
      reason,
      proof: "draft-v2",
    });
    eq(await read((st) => st.limitedUses[u.use_id].proof), "draft-v2");
  });
  await test(26, "争议撤销后当前有效成功恢复，原成功不丢失", async () => {
    const t = task("ops"),
      k = {
        id: (await a("ops", "checkout_knowledge", { id: claim, task: t }))
          .issue_id,
        task: t,
      };
    await a("ops", "bind_artifact", {
      ...k,
      artifact: "monthly",
      version: "2",
    });
    await a("ops", "report_outcome", {
      ...k,
      outcome: "success",
      proof: "P-1",
      reason,
    });
    await a("lead", "verify_outcome", { id: k.id, ok: true, reason });
    const ref = await evidence("qa", "independent-new");
    const d = await a("qa", "challenge", {
      id: claim,
      reason,
      reproduced: true,
      ref,
    });
    eq(d.state, "hold");
    const b = await a("ops", "impact");
    eq(b.historicalVerified, 1);
    eq(b.current.reused, 0);
    await a("lead", "resolve", { id: d.id, decision: "dismiss", reason });
    eq((await a("ops", "impact")).current.reused, 0);
    await a("lead", "review", { id: claim, decision: "resume", reason });
    eq((await a("ops", "impact")).current.reused, 1);
  });
  await test(27, "推广缺一份授权时不能通过", async () => {
    await cfg("limited");
    await prefs("analyst");
    const x = await propose("repair", { promote: true, refs: [e1, e2] });
    const p = (await offers("analyst"))[0].id;
    await take(p, "analyst");
    const j = await a("analyst", "request_check", {
      task: task("analyst"),
      id: p,
      resource: "build-pair",
    });
    eq((await push(await sign(j.id))).state, "passed");
    eq((await search()).length, 0);
    await a("dev", "source_release", { id: x.id, approved: true, reason });
    await deny(review(x.id));
    ok(await read((st) => st.claims[x.id].shareDecisions.dev.approved));
  });
  await test(28, "两种口径只在影响决策时升级，代理不得决策", async () => {
    const { p, c } = await setup("shadow", "repair", { owner: "ops" });
    await deny(decide(p, "escalate"));
    await decide(p, "escalate", { impact: "影响是否继续使用退出统计" });
    await deny(
      a(
        "ops",
        "decide_review",
        {
          task: task("ops"),
          id: p,
          action: "decision",
          verdict: "act",
          reason,
        },
        false,
      ),
    );
    await decide(p, "decision", { verdict: "both" }, "ops");
    eq(await read((st) => st.claims[c].state), "pending");
    eq(await read((st) => values(st.rulings).length), 2);
  });
  await test(29, "责任人离职、代理过期或参与提案时保持未决", async () => {
    const { p, c } = await setup("shadow", "repair", {
      owner: "dev",
      deputy: "ops",
      until: Date.now() + 1000,
    });
    await change((st) => (st.people.dev.active = false));
    flags.now = () => Date.now() + 10000;
    eq(
      (await decide(p, "escalate", { impact: "影响报告口径" })).state,
      "unresolved",
    );
    await deny(decide(p, "decision", {}, "ops"));
    eq(await read((st) => st.claims[c].state), "pending");
  });
  await test(30, "个人拒绝不扣额，公共作业排队且纠错独立", async () => {
    const { p, c } = await setup("shadow", "repair", { daily: 0, slots: 2 });
    await read((st) => {
      const cap = budget(st, "A", Date.now());
      eq(cap.waiting, 1);
      eq(cap.queuedMinutes, st.claims[c].cost);
      eq(cap.remaining, cap.minutes - cap.reserved - cap.used - cap.queuedMinutes);
    });
    await prefs("analyst", { enabled: false });
    eq((await offers("analyst")).length, 0);
    await deny(take(p, "analyst"));
    eq((await job(p)).state, "queued");
    eq(await read((st) => values(st.jobs).length), 0);
    await a("dev", "withdraw_source", { id: e1, reason });
    ok(
      !(await a("ops", "checkout_knowledge", { task: task("ops"), id: claim }))
        .can_cite,
    );
  });
  await test(31, "人工与影子意见背离，须另行仲裁", async () => {
    const { p, c } = await setup();
    await op(p);
    eq((await audit())[0].opinions.length, 0);
    await decide(p, "initial", { verdict: "refute" });
    const x = (await audit())[0];
    ok(x.conflict && x.opinions.length === 1);
    await decide(p, "arbitrate", { verdict: "supplement" });
    eq(await read((st) => st.claims[c].state), "pending");
    eq(
      (await a("lead", "review_metrics", { task: owner }))[0].disagreements,
      1,
    );
  });
  await test(32, "小样本和全弃权不能越过风险上限", async () => {
    const data = Array.from(
      { length: 50 },
      (_, i) =>
        ({
          truth: "critical",
          family: String(i),
          followed: true,
          choice: "return",
        }) as Sample,
    );
    const r = quality(data, "limited", defaults);
    ok(
      !r.sufficient && r.zeroUpper && Math.abs(r.zeroUpper - 0.05816) < 0.0001,
    );
    const k = quality(
      data.map((x) => ({ ...x, choice: "abstain" })),
      "limited",
      { minimum: 2, coverage: 0.1, risk: 0.5 },
    );
    ok(!k.sufficient && k.covered.value === 0);
  });
  await test(33, "模型或签发方变更后旧能力和许可不可沿用", async () => {
    await ready();
    eq((await search()).length, 1);
    await prefs("qa", { model: "m2" });
    eq((await search()).length, 0);
    await prefs("qa");
    eq((await search()).length, 1);
    flags.trustedReview = undefined;
    eq((await search()).length, 0);
    ok(
      (await a("ops", "checkout_knowledge", { task: "ops-A-R8", id: r8 }))
        .can_cite,
    );
  });
  await test(
    34,
    "停用冻结新旧许可，保留人工和纠错，重放后可重新配置",
    async () => {
      const { c } = await ready();
      const u = await use((await search())[0].id);
      const incident = (action: string, proof?: string) =>
        a("lead", "incident_review", {
          task: owner,
          domain: "repair",
          action,
          reason,
          proof,
        });
      await incident("freeze");
      await deny(bind(u.use_id));
      await deny(cfg());
      await review(c);
      eq(await read((st) => st.claims[c].state), "active");
      await incident("replay", await evidence("lead", "verified-fix"));
      await cfg();
      eq((await search()).length, 0);
    },
  );
  await test(35, "旧库重复升级，快照加尾段恢复旧签认和限定记录", async () => {
    const old = (
      await a("ops", "checkout_knowledge", { task: task("ops"), id: claim })
    ).issue_id;
    await db.migrate();
    await db.migrate();
    await ready();
    const x = await use((await search())[0].id);
    const before = await db.backup();
    await bind(x.use_id);
    const tail = await db.tail(before.seq);
    const store = new Store(
      await s.pg.database("wb_restore_gov_" + Date.now()),
      db.tenant,
    );
    try {
      await store.migrate();
      await store.migrate();
      await deny(store.restore(before, tail, tail.high + 1));
      await store.restore(before, tail, tail.high);
      const check = await store.tx(
        "read",
        (st) => [
          st.issues[old].claim,
          st.claims[claim].reviewedBy,
          st.limitedUses[x.use_id].artifacts.length,
          values(st.proofs).length,
        ],
        true,
      );
      assert.deepEqual(check, [claim, "lead", 1, 1]);
      ok(tail.high > before.seq);
      writeFileSync(
        ".artifacts/gov-restore.json",
        JSON.stringify({
          snapshot: before.seq,
          watermark: tail.high,
          entries: tail.entries.length,
          oldIssued: true,
          reviewed: true,
          limited: true,
          proof: true,
        }),
      );
    } finally {
      await store.close();
    }
  });
  await test(36, "500 个审核机会按组保留缺失分母与未成熟状态", async () => {
    const keys: Obj[] = JSON.parse(
      readFileSync("tests/fixtures/audit-keys.json", "utf8"),
    );
    eq(keys.length, 500);
    eq(new Set(keys.map((x) => x.id)).size, 500);
    for (const g of "ABCDEF") {
      const set: Sample[] = keys.map((x, i) => ({
        family: x.family,
        truth: i % 10 ? x.truth : "undecided",
        choice: i % 3 && g !== "D" ? "abstain" : undefined,
        followed: false,
      }));
      const r = quality(set, "limited", defaults);
      eq(r.truth.num, 450);
      eq(r.truth.den, 500);
      ok(r.missed > 0 && !r.sufficient);
      eq(r.minutes.value, null);
      if (g === "D") eq(r.missed, 500);
    }
  });
} finally {
  await s.stop();
  writeFileSync(
    ".artifacts/governance-review.json",
    JSON.stringify(results, null, 2),
  );
}
console.log(
  "checked",
  results.length,
  "failed",
  results.filter((x) => !x.passed).map((x) => x.id),
);
if (results.length !== 36 || results.some((x) => !x.passed))
  process.exitCode = 1;
