import { liveSourceSql } from "../packages/db/discovery-projection.ts";
import { previewWithdraw, sourceLive } from "../packages/domain/knowledge.ts";
import { agentOps, reads } from "../packages/contracts/actions.ts";
import { hash } from "../packages/domain/model.ts";
import { sourceKey, sourceWithdrawn } from "../packages/domain/source-key.ts";
import { writeFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { tick } from "../apps/worker/main.ts";
import { syncDirectory } from "../packages/adapters/identity.ts";
import { opaque, values, type Obj, id } from "../packages/domain/model.ts";
import {
  loadDictionary,
  queryFitsContext,
  rank,
} from "../packages/domain/chinese.ts";
import { Store } from "../packages/db/store.ts";

import { person } from "../ops/seed.ts";
const s = await sandbox(),
  { api: a, db, flags, read, change, base } = s,
  { e1, e2, ev8, claim, r8, topic, q8, common } = s.seedData;
const task = "ops-A-R7",
  reason = "本地独立回归验证。";
const get = () => a("ops", "checkout_knowledge", { task, id: claim });
const withdraw = () => a("dev", "withdraw_source", { id: e1, reason });
const checks: Obj[] = [];
let passed = false;
const check = async (name: string, fn: () => Promise<void>) => {
  await s.reset();
  const started = performance.now();
  await fn();
  checks.push({ name, ms: Math.round(performance.now() - started) });
  console.log("OK", name);
};
const synced = async () => {
  await change((st) => (st.policies.system.lastSync = Date.now()));
};
const directory = (seq: number, fn: (x: Obj) => Obj) => ({
  seq,
  members: values(base.people).map(fn),
  products: ["A", "B"].map((id) => ({ id, releases: ["R7", "R8"] })),
  revocations: [],
});
try {
  const pair = [
    { source: "report@web", revision: "v1" },
    { source: "report", revision: "web@v1" },
  ];
  for (const [i, removed] of pair.entries())
    await check("撤回隔离 " + removed.source, async () => {
      const kept = pair[1 - i];
      const register = (
        fields: typeof removed,
        locator: string,
        origin?: string,
      ) =>
        a("dev", "evidence", {
          task: "dev-A-R7",
          ...fields,
          locator,
          origin,
          run: "独立记录",
          body: "验证原件不同位置。",
        });
      const first = await register(removed, "首处");
      const second = await register(removed, "第二处");
      const copy = await register(
        { source: "copy", revision: "1" },
        "转载",
        second.id,
      );
      const survivor = await register(kept, "独立原件");
      const child = await register(
        { source: "independent", revision: "1" },
        "独立转载",
        survivor.id,
      );
      await change((st) => {
        st.claims[claim].refs = [survivor.id];
        st.claims[claim].roots = [survivor.root];
      });
      assert.equal((await get()).can_cite, true);
      assert.deepEqual(
        await read((st) =>
          previewWithdraw(st, removed.source, removed.revision),
        ),
        { affectedClaims: 0, affectedEvidence: 3 },
      );
      assert.equal(
        (
          await a("dev", "withdraw_source", {
            id: first.id,
            reason,
            confirmCascade: true,
          })
        ).affectedCount,
        0,
      );
      await read((st) => {
        for (const x of [first, second, copy])
          assert.equal(st.evidence[x.id].live, false);
        for (const x of [survivor, child])
          assert.equal(sourceLive(st, st.evidence[x.id]), true);
      });
      assert.ok((await register(kept, "补证")).live);
      await assert.rejects(register(removed, "补证"), /原来源版本已撤回/);
      assert.ok(
        (await a("ops", "search_knowledge", { task })).some(
          (x: Obj) => x.id === claim,
        ),
      );
      assert.equal((await get()).can_cite, true);
    });
  await check("公共检索 SQL 区分中文与特殊字符来源", async () => {
    const now = Date.now();
    await change((st) => {
      Object.assign(st.evidence[e1], { source: "报告:@🧪", revision: "一" });
      Object.assign(st.evidence[e2], { source: "报告:", revision: "🧪@一" });
      st.policies.system.sourceTombstones = {
        [sourceKey("报告:@🧪", "一")]: now,
      };
      st.policies.system.tombstones = { [hash("T-03@1")]: now };
    });
    const args: unknown[] = [db.tenant, [e1, e2, ev8]];
    const system = await read((st) => st.policies.system);
    const sql = liveSourceSql(system, (value) => "$" + args.push(value));
    const result = await db.pool.query(
      `select id from record e where tenant=$1 and kind='evidence' and id=any($2::text[]) ${sql}`,
      args,
    );
    assert.deepEqual(result.rows, [{ id: e2 }]);
    assert.deepEqual(
      await read((st) =>
        [e1, e2, ev8].filter((id) => sourceLive(st, st.evidence[id])),
      ),
      [e2],
    );
  });
  await check("升级撤回摘要，保留存档审计和不确定记录", async () => {
    const at = Date.now();
    const aid = id("A");
    const digest = hash("report@web@v1"),
      missing = hash("T-02@1"),
      repeated = hash("T-03@1");
    await change((st) => {
      Object.assign(st.evidence[e1], pair[0]);
      st.policies.system.tombstones = { [repeated]: at - 1 };
    });
    await change((st) => {
      st.policies.system.tombstones = {
        [digest]: at,
        [missing]: at,
        [repeated]: at,
      };
      for (const key of [e1, e2, ev8])
        Object.assign(st.evidence[key], { live: false, withdrawn: at });
      st.audit[aid] = {
        id: aid,
        op: "operation",
        action: "withdraw_source",
        target: e1,
        at,
      };
    });
    await db.pool.query(
      `with moved as (delete from journal where tenant=$1 and kind='audit' and id=$2 returning *)
      insert into journal_archive select * from moved`,
      [db.tenant, aid],
    );
    const snapshot = await db.backup();
    const restored = new Store(
      await s.pg.database("wb_old_tombstones_" + Date.now()),
      db.tenant,
    );
    try {
      await restored.restore(
        snapshot,
        { tenant: db.tenant, high: snapshot.seq, entries: [] },
        snapshot.seq,
        true,
      );
      await restored.tx(
        "inspect",
        (st) => {
          const system = st.policies.system;
          assert.ok(sourceWithdrawn(system, "report", "web@v1"));
          assert.equal(
            system.unresolvedTombstones[digest].reason,
            "incomplete_or_repeated_history",
          );
        },
        true,
      );
    } finally {
      await restored.close();
    }
    await db.migrate();
    await assert.rejects(db.writeProbe("11"), /writer version 14/);
    const before = await db.backup();
    await db.migrate();
    assert.equal((await db.backup()).seq, before.seq);
    await read((st) => {
      const p = st.policies.system;
      assert.equal(p.tombstones[digest], at);
      assert.equal(p.sourceTombstones?.[sourceKey("report@web", "v1")], at);
      assert.equal(sourceWithdrawn(p, "report", "web@v1"), false);
      assert.equal(sourceWithdrawn(p, "T-02", "1"), true);
      assert.equal(
        p.unresolvedTombstones[missing].reason,
        "missing_or_conflicting_audit",
      );
      assert.equal(
        p.unresolvedTombstones[repeated].reason,
        "incomplete_or_repeated_history",
      );
    });
  });
  await check(
    "严格模式下失效指标阻断正向复核，保留否决与反例入口",
    async () => {
      const { issue_id: id } = await get();
      await a("ops", "bind_artifact", {
        task,
        id,
        artifact: "report",
        version: "v1",
      });
      await a("ops", "report_outcome", {
        task,
        id,
        outcome: "success",
        reason,
        proof: "复核证据",
      });
      await change((st) => {
        st.claims[claim].metricContract = { metricRef: "demo.unlisted@v1" };
        st.policies.A.contractMode = "strict";
      });
      const queue = await a("lead", "review_queue");
      assert.match(
        queue.outcomes.find((x: Obj) => x.id === id).blockedReason,
        /指标契约/,
      );
      const before = await read((st) => st.issues[id]);
      await assert.rejects(
        a("lead", "verify_outcome", { id, ok: true, reason }),
        (e: any) => e.status === 409,
      );
      assert.deepEqual(await read((st) => st.issues[id]), before);
      await a("lead", "verify_outcome", { id, ok: false, reason });
      await a("ops", "report_outcome", {
        id,
        task,
        outcome: "counter",
        reason,
      });
      assert.ok(
        await read((st) => values(st.feedback).some((x) => x.issue === id)),
      );
    },
  );
  await check("仅核验关联来源、跨代转载、授权后撤权与离线拒绝", async () => {
    await synced();
    const calls: string[][] = [];
    let deny = "";
    flags.sourceCheck = async (_, refs) => {
      calls.push(refs.map((x) => x.id));
      return Object.fromEntries(refs.map((x) => [x.id, x.id !== deny]));
    };
    await a("ops", "subscribe", { product: "A", enabled: true });
    assert.equal(calls.length, 0);
    await a("ops", "read_thread", { topic: q8 });
    assert.deepEqual(calls.pop(), [ev8]);
    const x = await get();
    assert.ok(x.can_cite);
    assert.deepEqual(calls.pop()?.sort(), [e1, e2].sort());
    const e = await a("dev", "evidence", {
      task: "dev-A-R7",
      source: "S-01",
      revision: "1",
      run: "second",
      locator: "复查记录第二处",
      body: "复查相同原件的另一位置。",
    });
    assert.ok(e.id);
    assert.ok(calls.at(-1)?.includes(e1));
    const child = await a("dev", "evidence", {
      task: "dev-A-R7",
      source: "new-copy",
      revision: "1",
      run: "third",
      origin: e1,
      locator: "转载页",
      body: "复核转载来源。",
    });
    deny = e1;
    assert.equal((await get()).can_cite, false);
    await assert.rejects(a("ops", "revalidate", { task, id: x.issue_id }));
    await assert.rejects(a("dev", "evidence_detail", { id: child.id }));
    assert.equal(
      (await a("ops", "home")).topics.some((q: Obj) => q.id === topic),
      false,
    );
    flags.sourceCheck = async () => {
      throw Error("offline");
    };
    await assert.rejects(get(), (e: any) => e.status === 503);
    assert.equal(await read((st) => values(st.issues).length), 1);
  });
  await check("邀请与订阅按接收人检查，盲审待办隐藏原题", async () => {
    await synced();
    await a("ops", "subscribe", { product: "A", enabled: true });
    flags.sourceCheck = async (user, refs) =>
      Object.fromEntries(refs.map((x) => [x.id, user.uid !== "ops"]));
    const q = await a("dev", "ask", {
      task: "dev-A-R7",
      title: "独立核实不展示的标题",
      body: "原始记录需要独立核对。",
      functions: ["测试"],
      depts: ["质量保障"],
      invite: ["ops", "qa"],
      important: true,
      refs: [e1],
    });
    const owners = await read((st) =>
      values(st.invites)
        .filter((i) => i.topic === q.id)
        .map((i) => i.owner),
    );
    assert.deepEqual(owners, ["qa"]);
    assert.equal(
      await read(
        (st) =>
          values(st.outbox).filter((x) => x.topic === q.id && x.owner === "ops")
            .length,
      ),
      0,
    );
    const notice = (await a("qa", "inbox")).find((x: Obj) => x.topic === q.id);
    assert.ok(
      notice.summary.includes("独立核实任务") &&
        !notice.summary.includes("不展示") &&
        notice.release === "R7",
    );
  });
  await check("补证原子回滚、重复请求不增记录、敏感字段草稿清理", async () => {
    const b = {
      topic,
      task: "dev-A-R7",
      source: "atomic",
      revision: "1",
      run: "atom",
      body: "本地检查 HTTP POST JSON API 报文",
      locator: "第二页",
    };
    await a("dev", "topic_state", { topic, state: "archived" });
    await assert.rejects(a("dev", "supplement", b));
    assert.equal(
      await read((st) =>
        values(st.evidence).some((e) => e.source === "atomic"),
      ),
      false,
    );
    await a("dev", "topic_state", { topic, state: "open" });
    const r = await a("dev", "supplement", { ...b, request: "idempotent" });
    assert.ok(r.evidence);
    await a("dev", "supplement", { ...b, request: "idempotent" });
    assert.equal(
      await read(
        (st) =>
          values(st.messages).filter((x) => x.refs.includes(r.evidence)).length,
      ),
      1,
    );
    const draft = await a("dev", "propose", {
      ...common,
      body: "用户明细不可外发。",
      trigger: "发版时复核",
    });
    const row = (await a("dev", "home")).drafts.find(
      (x: Obj) => x.id === draft.id,
    );
    assert.equal(row.action, "propose");
    assert.equal(row.fields.trigger, "发版时复核");
    assert.deepEqual(row.fields.refs, common.refs);
    assert.ok(!JSON.stringify(row).includes("用户明细"));
    assert.ok(!(await a("qa", "home")).drafts.length);
    await a("dev", "discard_draft", { id: row.id });
    assert.ok(!(await a("dev", "home")).drafts.length);
  });
  await check(
    "跨版本提案待审期间基础暂停须拒批，同范围独立修订仍可走审核",
    async () => {
      const p = await a("dev", "propose", {
        ...common,
        topic: q8,
        task: "dev-A-R8",
        base: claim,
        refs: [ev8],
        body: "目标版本需核查接收链路。",
      });
      await a("qa", "source_release", { id: p.id, approved: true, reason });
      await a("lead", "review", { id: claim, decision: "pause", reason });
      await assert.rejects(
        a("lead", "review", { id: p.id, decision: "approve", reason }),
        /推广所依据/,
      );
      const local = await a("dev", "propose", {
        ...common,
        base: claim,
        body: "相同范围的最新结论须核查接收记录。",
      });
      await assert.rejects(
        a("lead", "review", {
          id: local.id,
          decision: "approve",
          reason,
          neutralTitle: "必须全部停用",
        }),
      );
      await a("lead", "review", {
        id: local.id,
        decision: "approve",
        reason,
        neutralTitle: "统计复查范围",
        scenario: "版本验收",
      });
      assert.equal(
        (await a("ops", "search_knowledge", { task }))[0].subject,
        "统计复查范围",
      );
      assert.equal(
        (await a("ops", "checkout_knowledge", { task: "ops-A-R8", id: r8 }))
          .can_cite,
        true,
      );
    },
  );
  const reports = [
    { artifact: "report@web", version: "v1" },
    { artifact: "report", version: "web@v1" },
    { artifact: "report", version: "v2" },
  ];
  const bind = (id: string, index: number) =>
    a("ops", "bind_artifact", { task, id, ...reports[index] });
  const fullSweep = async () => {
    await db.pool.query("update upkeep set dirty=true where tenant=$1", [
      db.tenant,
    ]);
    await tick(db);
  };
  await check(
    "WB-041 不同报告版本独立送达和处理，重复关联及扫描不增发",
    async () => {
      const { issue_id: id } = await get();
      for (const index of [0, 1, 0, 2]) await bind(id, index);
      const other = await get();
      await bind(other.issue_id, 0);
      await withdraw();
      await tick(db);
      await tick(db);
      const effects = async () => (await a("ops", "impact")).effects as Obj[];
      const items = await effects();
      assert.equal(items.length, 3);
      const first = items.find(
        (x) => x.targetDetails.artifact === reports[0].artifact,
      )!;
      const second = items.find(
        (x) => x.targetDetails.version === reports[1].version,
      )!;
      assert.notEqual(first.id, second.id);
      const sent: string[] = [];
      await tick(db, async (_, event) => {
        sent.push(event);
      });
      const notices = () =>
        read((st) =>
          values(st.notices)
            .filter((n) => n.kind === "correction")
            .map((n) => n.id)
            .sort(),
        );
      const ids = await notices();
      assert.equal(ids.length, 3);
      assert.ok(ids.every((key) => sent.includes(key)));
      assert.ok(
        (await effects()).every(
          (x) => x.delivery === "delivered" && x.action === "pending",
        ),
      );
      await a("ops", "acknowledge", {
        id: first.id,
        action: "fixed",
        reason,
        proof: "回执甲",
      });
      await fullSweep();
      assert.deepEqual(await notices(), ids);
      const after = await effects();
      assert.equal(after.length, 3);
      assert.equal(after.find((x) => x.id === first.id)?.proof, "回执甲");
      assert.equal(after.find((x) => x.id === second.id)?.action, "pending");
      const page = await s.login("ops", 390);
      try {
        await page.goto(s.origin + "/#impact");
        const item = page
          .locator("section")
          .filter({ has: page.getByText("回执甲", { exact: true }) });
        await item.getByText("report@web", { exact: true }).waitFor();
        await item.getByText("v1", { exact: true }).waitFor();
        await page.getByText("web@v1", { exact: true }).first().waitFor();
        await s.shot(page, "correction-targets");
      } finally {
        await page.close();
      }
      await change((st) => {
        st.evidence[e1].access = false;
      });
      const masked = await effects();
      assert.equal(masked.length, 3);
      for (const x of masked)
        assert.deepEqual(x, { id: x.id, action: x.action, redacted: true });
    },
  );
  await check("WB-041 同名任务、交付物及不同负责人互不覆盖", async () => {
    const { issue_id: id } = await get();
    await bind(id, 0);
    await change((st) => {
      const original = st.issues[id];
      st.issues.taskOnly = {
        ...structuredClone(original),
        id: "taskOnly",
        key: "taskOnly",
        task: "report@web@v1",
        artifacts: [],
      };
      st.issues.otherOwner = {
        ...structuredClone(original),
        id: "otherOwner",
        key: "otherOwner",
        owner: "lead",
      };
    });
    await withdraw();
    await tick(db);
    await fullSweep();
    const { effects } = await a("ops", "impact");
    assert.deepEqual(effects.map((x: Obj) => x.targetDetails.kind).sort(), [
      "artifact",
      "task",
    ]);
    assert.equal((await a("lead", "impact")).effects.length, 1);
  });
  await check(
    "WB-041 全量核对沿用唯一旧回执，歧义回执保留原件且不向子项复制",
    async () => {
      const { issue_id: id } = await get();
      for (const index of [0, 1, 2]) await bind(id, index);
      await withdraw();
      const legacy = await read((st) =>
        values(st.events).find((e) => e.kind === "invalidation")!,
      );
      const targets = ["report@web@v1", "report@v2"];
      const [ambiguous, unique] = targets.map((target) =>
        hash([legacy.id, "ops", target].join("|")),
      );
      await change((st) => {
        st.events[legacy.id].state = "done";
        for (const [i, key] of [ambiguous, unique].entries()) {
          st.effects[key] = {
            id: key,
            issue: id,
            incident: legacy.id,
            product: "A",
            target: targets[i],
            owner: i ? "lead" : "ops",
            action: "fixed",
            delivery: "seen",
            proof: "旧凭据",
            at: legacy.at,
            due: legacy.at + 86400000,
          };
        }
      });
      await fullSweep();
      await fullSweep();
      await read((st) => {
        assert.equal(values(st.effects).length, 4);
        assert.equal(st.effects[ambiguous].ambiguousTarget, true);
        assert.equal(st.effects[ambiguous].proof, "旧凭据");
        assert.equal(st.effects[unique].owner, "lead");
        assert.equal(st.effects[unique].proof, "旧凭据");
        assert.equal(st.effects[unique].delivery, "seen");
        assert.deepEqual(st.effects[unique].targetDetails, {
          kind: "artifact",
          ...reports[2],
        });
        assert.equal(
          values(st.effects).filter((e) => e.action === "pending" && !e.proof)
            .length,
          2,
        );
        assert.equal(
          values(st.notices).filter((n) => n.kind === "correction").length,
          2,
        );
      });
    },
  );
  await check(
    "撤回后修复已完成事件的缺失影响、站内信与外发队列，重复取用不掩盖已引用",
    async () => {
      const one = await get(),
        two = await get();
      await a("ops", "cite", { task, id: one.issue_id });
      await a("ops", "report_outcome", {
        task,
        id: two.issue_id,
        outcome: "unused",
        reason,
      });
      await withdraw();
      await tick(db);
      const effect = await read((st) => values(st.effects)[0]);
      assert.equal(effect.issue, one.issue_id);
      const n = await read((st) =>
        values(st.notices).find((x) => x.object === effect.id)!,
      );
      await change((st) => {
        delete st.effects[effect.id];
        delete st.outbox[n.id];
        delete st.notices[n.id];
      });
      await tick(db);
      await tick(db);
      assert.deepEqual(
        await read((st) => [
          values(st.effects).length,
          !!st.notices[n.id],
          !!st.outbox[n.id],
        ]),
        [1, true, true],
      );
      await change((st) => {
        delete st.outbox[n.id];
      });
      await tick(db);
      assert.ok(await read((st) => !!st.outbox[n.id]));
      const sent: string[] = [];
      const send = async (_: string, k: string) => {
        sent.push(k);
      };
      await Promise.all([tick(db, send), tick(db, send)]);
      await tick(db, send);
      assert.equal(sent.length, new Set(sent).size);
      assert.ok(sent.includes(n.id));
    },
  );
  await check(
    "目录资料重排不误注销，降权移交和完整性扫描不重复通知",
    async () => {
      const r = await get();
      await withdraw();
      await tick(db);
      await syncDirectory(
        db,
        directory(1, (p) => ({
          ...p,
          name: p.name + "甲",
          products: [...p.products].reverse(),
        })),
      );
      assert.equal((await db.profile(person("ops"))).epoch, 1);
      await syncDirectory(
        db,
        directory(2, (p) => (p.id === "ops" ? { ...p, active: false } : p)),
      );
      await assert.rejects(db.profile(person("ops")));
      await db.pool.query("update upkeep set dirty=true where tenant=$1", [
        db.tenant,
      ]);
      await tick(db);
      const e = await read((st) =>
        values(st.effects).find((i) => i.issue === r.issue_id)!,
      );
      assert.equal(e.owner, "lead");
      assert.equal(
        await read(
          (st) =>
            values(st.notices).filter(
              (n) => n.object === e.id && n.owner === "lead",
            ).length,
        ),
        1,
      );
    },
  );
  await check(
    "多字符产品、别名、操作系统版本、词典冲突、长句错字和技术术语",
    async () => {
      const policies = {
        foo: {
          id: "CoreApp",
          name: "社交大厅",
          aliases: ["主包"],
          releases: ["R7", "R8"],
        },
        bar: {
          id: "StarPro",
          name: "星球旅社",
          aliases: ["星旅"],
          releases: ["R7"],
        },
      };
      for (const q of ["StarPro 退出", "星球旅社退出", "星旅 退出", "R8 退出"])
        assert.equal(queryFitsContext(q, "CoreApp", "R7", policies), false);
      assert.equal(
        queryFitsContext(
          "iOS v18 上 R7 退出事件漏报",
          "CoreApp",
          "R7",
          policies,
        ),
        true,
      );
      assert.throws(() =>
        loadDictionary([
          ["合计", "汇总"],
          ["总额", "汇总"],
        ]),
      );
      assert.equal(loadDictionary([["语言", "C++"]]).get("c++"), "语言");
      assert.ok(
        rank("媒介采购电子发漂抬头对不上，退单核对依据", [
          "媒介采购电子发票抬头核对",
          "电子发票抬头信息不一致时退回并核验采购依据",
        ]) > 0,
      );
      for (const x of [
        "检查 SDK IOS CDN 上报日志",
        "HTTP POST JSON API 返回错误",
        "核对 https://docs.example.com/" + "section/".repeat(12) + "记录",
      ])
        assert.equal(opaque(x), false);
      for (const x of [
        "说明" + "X".repeat(65),
        "核对 https://docs.example.com/" + "a".repeat(80),
        "正文\u200b内容",
        "ZZZ YYY QQQ 禁用编码",
      ])
        assert.equal(opaque(x), true);
    },
  );
  await check("目录接手人未获原件授权时不分配，保持待人工处置", async () => {
    await get();
    await withdraw();
    await tick(db);
    await synced();
    flags.sourceCheck = async () => ({});
    await syncDirectory(
      db,
      directory(8, (p) => (p.id === "ops" ? { ...p, active: false } : p)),
    );
    assert.equal(await read((st) => values(st.effects)[0].owner), "unassigned");
    assert.equal(
      await read(
        (st) =>
          values(st.notices).filter(
            (n) => n.kind === "correction" && n.owner === "lead",
          ).length,
      ),
      0,
    );
  });
  await check("冷归档预演、授权过期、旧快照增量恢复、旧请求幂等", async () => {
    const req = {
      product: "A",
      release: "R7",
      title: "归档验证",
      request: "archive-task",
    };
    const t = await a("ops", "create_task", req);
    await change((st) => {
      for (const k of ["ops", "audit"] as const)
        for (const x of values(st[k])) x.at = 1;
    });
    await change((st) => {
      st.grants.archived = {
        id: "archived",
        exp: 1,
        owner: "ops",
        digest: "expired",
        agent: "archived",
        actions: [],
        autonomous: false,
        epoch: 1,
      };
    });
    const snapshot = await db.backup();
    const u = await get();
    assert.ok(u.can_cite);
    await db.pool.query(
      "update changes set created_at=to_timestamp(1) where tenant=$1",
      [db.tenant],
    );
    const preview = await db.maintain(90);
    assert.ok(preview.journal && preview.changes);
    assert.equal(preview.grants, 1);
    assert.deepEqual(await db.maintain(90, false), preview);
    assert.equal((await a("ops", "create_task", req)).id, t.id);
    assert.equal((await a("lead", "history", { id: claim })).actions.length, 1);
    const tail = await db.tail(snapshot.seq);
    const copy = new Store(
      await s.pg.database("wb_cold_" + Date.now()),
      db.tenant,
    );
    try {
      await copy.migrate();
      await copy.restore(snapshot, tail, tail.high);
      assert.ok(
        await copy.tx(
          "check",
          (st) => st.issues[u.issue_id] && !st.grants.archived,
          true,
        ),
      );
    } finally {
      await copy.close();
    }
  });
  await check(
    "刷新与前进后退保留查询，切回重验不新增发放，撤回清除正文",
    async () => {
      const p = await s.login("ops");
      await p.getByLabel("当前任务").selectOption(task);
      await p.getByRole("textbox", { name: "搜索" }).fill("退出统计");
      await p.getByRole("button", { name: "搜索", exact: true }).click();
      await p.getByText("退出事件统计口径", { exact: true }).first().waitFor();
      assert.ok(p.url().includes("#knowledge?"));
      await p.getByRole("button", { name: "核验取用" }).first().click();
      await p.getByTestId("checkout").waitFor();
      const rerun = async () => {
        const response = p.waitForResponse((r) =>
          r.url().endsWith("/api/revalidate"),
        );
        await p.evaluate(() =>
          document.dispatchEvent(new Event("visibilitychange")),
        );
        return (await response).status();
      };
      assert.equal(await rerun(), 200);
      await p.getByTestId("checkout").waitFor();
      assert.equal(await read((st) => values(st.issues).length), 1);
      await withdraw();
      assert.equal(await rerun(), 409);
      const dialog = p.getByRole("dialog", { name: "核验权限" });
      await dialog
        .getByText("身份、权限或记录已变化，已关闭原内容。", { exact: true })
        .waitFor();
      assert.equal(await p.getByTestId("checkout").count(), 0);
      assert.ok(
        await p.locator(".shell").evaluate((el) => el.hasAttribute("inert")),
      );
      await dialog.getByRole("button", { name: "刷新页面" }).click();
      const checkQuery = async () => {
        assert.equal(
          await p.getByRole("textbox", { name: "搜索" }).inputValue(),
          "退出统计",
        );
        assert.equal(await p.getByTestId("checkout").count(), 0);
      };
      await checkQuery();
      const knowledge = p.url();
      await p.getByRole("button", { name: "社区议题" }).click();
      await p.waitForURL((url) => url.href !== knowledge);
      const community = p.url();
      await p.goBack();
      await p.waitForURL(knowledge);
      await checkQuery();
      await p.goForward();
      await p.waitForURL(community);
      assert.equal(await read((st) => values(st.issues).length), 1);
      await p.close();
    },
  );
  // ---- 交付前引用检查 delivery_check（#101） ----
  const dcCatalog = {
    product: "A",
    metricId: "demo.d1",
    version: "v1",
    unit: "ratio",
    formula: "back / total",
    requiredRoles: [
      {
        role: "back",
        allowedAggregations: ["count_distinct"],
        dedupKey: "user_id",
        filterDimensions: ["app"],
      },
      {
        role: "total",
        allowedAggregations: ["count_distinct"],
        dedupKey: "user_id",
        filterDimensions: ["app"],
      },
    ],
    requiredWindowDays: 7,
    reason,
  };
  const dcContract = {
    metricRef: "demo.d1@v1",
    unit: "ratio",
    formula: "back / total",
    inputs: [
      {
        role: "back",
        aggregation: "count_distinct",
        dedupKey: "user_id",
        filters: { app: "wanba" },
      },
      {
        role: "total",
        aggregation: "count_distinct",
        dedupKey: "user_id",
        filters: { app: "wanba" },
      },
    ],
    window: { mature: true, observedDays: 7 },
  };
  let dcSeq = 0;
  const dcEvidence = async (label: string) => {
    dcSeq += 1;
    const ev = await a("dev", "evidence", {
      task: "dev-A-R7",
      source: "DC-" + dcSeq,
      revision: "1",
      run: "run-dc-" + dcSeq,
      locator: "交付检查记录第" + dcSeq + "行",
      body: "第" + dcSeq + "号独立核对记录：" + label + "。",
    });
    return ev.id as string;
  };
  const dcClaim = async (label: string, extra: Obj = {}) => {
    dcSeq += 1;
    const p = await a("dev", "propose", {
      ...common,
      body: `交付检查夹具${dcSeq}号：${label}的结论主体需要独立核对后才能引用。`,
      ...extra,
    });
    await a("lead", "review", {
      id: p.id,
      decision: "approve",
      reason,
      neutralTitle: "交付核对" + dcSeq + "号",
      scenario: "交付前引用核对",
    });
    return p.id as string;
  };
  const dcBind = async (
    claimId: string,
    artifact: string,
    version: string,
    extra: Obj = {},
  ) => {
    const r = await a("ops", "checkout_knowledge", {
      task,
      id: claimId,
      ...extra,
    });
    assert.ok(r.can_cite, "checkout should be usable for " + claimId);
    await a("ops", "cite", { task, id: r.issue_id });
    await a("ops", "bind_artifact", {
      task,
      id: r.issue_id,
      artifact,
      version,
    });
    return r.issue_id as string;
  };
  const dcStamp = (at: number) => {
    const d = new Date(at);
    const p = (n: number) => String(n).padStart(2, "0");
    return (
      d.getFullYear() +
      "-" +
      p(d.getMonth() + 1) +
      "-" +
      p(d.getDate()) +
      " " +
      p(d.getHours()) +
      ":" +
      p(d.getMinutes()) +
      ":" +
      p(d.getSeconds())
    );
  };
  await check(
    "交付检查：同一报告两个版本分别核对，逐条与单条重验一致",
    async () => {
      const configure = (deprecated: boolean, contractMode = "strict") =>
        a("lead", "configure_metric", {
          ...dcCatalog,
          deprecated,
          contractMode,
        });
      await configure(false, "strict");
      const cOk = await dcClaim("有效");
      const cWithdrawn = await dcClaim("已撤回");
      const cSuperseded = await dcClaim("已替代");
      const cHold = await dcClaim("反例");
      const cQuestion = await dcClaim("未决争议");
      const cCounter = await dcClaim("存在反例", {
        counter: "存在已复现的反例，需核对适用边界。",
      });
      const cDeprecated = await dcClaim("废弃口径", {
        metricContract: dcContract,
      });
      const cV2Ok = await dcClaim("第二版有效");
      const cV2Hold = await dcClaim("第二版反例");
      const iOk = await dcBind(cOk, "WEEKLY", "v1");
      const iWithdrawn = await dcBind(cWithdrawn, "WEEKLY", "v1");
      const iSuperseded = await dcBind(cSuperseded, "WEEKLY", "v1");
      const iHold = await dcBind(cHold, "WEEKLY", "v1");
      const iQuestion = await dcBind(cQuestion, "WEEKLY", "v1");
      const iCounter = await dcBind(cCounter, "WEEKLY", "v1");
      const iDeprecated = await dcBind(cDeprecated, "WEEKLY", "v1", {
        metricContract: dcContract,
      });
      const iV2Ok = await dcBind(cV2Ok, "WEEKLY", "v2");
      const iV2Hold = await dcBind(cV2Hold, "WEEKLY", "v2");
      await configure(true, "strict");
      const at = Date.now();
      await change((st) => {
        st.claims[cWithdrawn].state = "withdrawn";
        st.claims[cSuperseded].state = "superseded";
        st.disputes["D-dc-hold"] = {
          id: "D-dc-hold",
          claim: cHold,
          reason: "可复现反例",
          state: "hold",
          owner: "qa",
          at,
        };
        st.disputes["D-dc-q"] = {
          id: "D-dc-q",
          claim: cQuestion,
          reason: "口径待核实",
          state: "question",
          owner: "qa",
          at,
        };
        st.disputes["D-dc-v2"] = {
          id: "D-dc-v2",
          claim: cV2Hold,
          reason: "可复现反例",
          state: "hold",
          owner: "qa",
          at,
        };
      });
      const v1 = await a("ops", "delivery_check", {
        artifact: "WEEKLY",
        version: "v1",
      });
      const v2 = await a("ops", "delivery_check", {
        artifact: "WEEKLY",
        version: "v2",
      });
      assert.deepEqual(v1.report, { artifact: "WEEKLY", version: "v1" });
      assert.equal(v1.coverage, "visible_registered_only");
      assert.equal(v1.registered, 7);
      assert.equal(v1.needsAction, 6);
      assert.equal(v1.allUsable, false);
      assert.equal(v1.truncated, false);
      assert.deepEqual(
        v1.items.map((x: Obj) => x.issue).sort(),
        [
          iOk,
          iWithdrawn,
          iSuperseded,
          iHold,
          iQuestion,
          iCounter,
          iDeprecated,
        ].sort(),
      );
      const by = (res: Obj) =>
        Object.fromEntries(res.items.map((x: Obj) => [x.issue, x]));
      const row1 = by(v1);
      assert.equal(row1[iOk].state, "usable");
      assert.equal(
        row1[iOk].link,
        "#k/" + encodeURIComponent(cOk.split("@")[0]) + "/revisions/1",
      );
      assert.equal(row1[iWithdrawn].state, "invalid");
      assert.match(row1[iWithdrawn].reason, /已撤回/);
      assert.equal(row1[iSuperseded].state, "invalid");
      assert.match(row1[iSuperseded].reason, /已被新版替代/);
      assert.equal(row1[iHold].state, "verify");
      assert.match(row1[iHold].reason, /反例/);
      assert.equal(row1[iQuestion].state, "verify");
      assert.match(row1[iQuestion].reason, /未解决争议/);
      assert.equal(row1[iCounter].state, "verify");
      assert.match(row1[iCounter].reason, /未解决争议或反例/);
      assert.equal(row1[iDeprecated].state, "verify");
      assert.match(row1[iDeprecated].reason, /指标契约/);
      for (const row of v1.items) {
        assert.ok(row.reason && row.next);
        assert.equal(row.product, "A");
        assert.equal(row.release, "R7");
      }
      // 版本间不串记录
      assert.equal(v2.registered, 2);
      assert.equal(v2.needsAction, 1);
      assert.equal(v2.allUsable, false);
      assert.deepEqual(
        v2.items.map((x: Obj) => x.issue).sort(),
        [iV2Ok, iV2Hold].sort(),
      );
      const row2 = by(v2);
      assert.equal(row2[iV2Ok].state, "usable");
      assert.equal(row2[iV2Hold].state, "verify");
      // 逐条结果与单条重验一致
      const revalidate = async (issueId: string) => {
        try {
          return {
            ok: true,
            ...(await a("ops", "revalidate", { task, id: issueId })),
          };
        } catch (e) {
          return { ok: false, status: (e as { status?: number }).status };
        }
      };
      const rOk = await revalidate(iOk);
      assert.equal(rOk.ok, true);
      assert.equal(rOk.can_cite, true);
      assert.equal(rOk.decision, "usable");
      assert.equal((await revalidate(iWithdrawn)).ok, false);
      assert.equal((await revalidate(iWithdrawn)).status, 409);
      assert.equal((await revalidate(iSuperseded)).status, 409);
      assert.equal((await revalidate(iHold)).status, 409);
      // 非 hold 未决争议：重验仍可引用，交付检查按更严格的需核对处理，并与 impact 的争议标记一致
      const rQuestion = await revalidate(iQuestion);
      assert.equal(rQuestion.ok, true);
      assert.equal(rQuestion.can_cite, true);
      const impact = await a("ops", "impact");
      assert.ok(impact.contested.includes(iQuestion));
      // 记录自带反例：重验仍放行，交付检查按需核对处理
      const rCounter = await revalidate(iCounter);
      assert.equal(rCounter.ok, true);
      assert.equal(rCounter.can_cite, true);
      const rDeprecated = await revalidate(iDeprecated);
      assert.equal(rDeprecated.ok, true);
      assert.equal(rDeprecated.can_cite, false);
      assert.equal(rDeprecated.decision, "needs_evidence");
      // 列表模式：按最近绑定倒序给出每组数量，不返回明细
      const list = await a("ops", "delivery_check", {});
      assert.equal(list.report, null);
      assert.deepEqual(list.items, []);
      assert.equal(list.allUsable, false);
      assert.equal(list.truncated, false);
      assert.equal(list.coverage, "visible_registered_only");
      const reports = Object.fromEntries(
        list.reports.map((x: Obj) => [
          JSON.stringify([x.artifact, x.version]),
          x,
        ]),
      );
      assert.deepEqual(reports[JSON.stringify(["WEEKLY", "v1"])], {
        artifact: "WEEKLY",
        version: "v1",
        registered: 7,
        needsAction: 6,
      });
      assert.deepEqual(reports[JSON.stringify(["WEEKLY", "v2"])], {
        artifact: "WEEKLY",
        version: "v2",
        registered: 2,
        needsAction: 1,
      });
    },
  );
  await check(
    "交付检查：结构化报告标识不串号，旧拼接目标与错配版本不归属",
    async () => {
      const c1 = await dcClaim("碰撞甲");
      const c2 = await dcClaim("碰撞乙");
      const c3 = await dcClaim("双绑定");
      const i1 = await dcBind(c1, "report@web", "v1");
      const i2 = await dcBind(c2, "report", "web@v1");
      const i3 = await dcBind(c3, "report@web", "v1");
      await a("ops", "bind_artifact", {
        task,
        id: i3,
        artifact: "report",
        version: "web@v1",
      });
      const at = Date.now();
      await change((st) => {
        // 旧版拼接目标（report@web@v1）与错配版本的结构化目标都不应归属到任何一方
        st.effects["legacy-dc-ambig"] = {
          id: "legacy-dc-ambig",
          issue: i1,
          incident: "INC-dc-legacy",
          product: "A",
          target: "report@web@v1",
          ambiguousTarget: true,
          owner: "ops",
          action: "pending",
          delivery: "seen",
          at,
          due: at + 86400000,
        };
        st.effects["legacy-dc-other"] = {
          id: "legacy-dc-other",
          issue: i1,
          incident: "INC-dc-other",
          product: "A",
          target: "其他@v9",
          owner: "ops",
          action: "pending",
          delivery: "seen",
          targetDetails: { kind: "artifact", artifact: "其他", version: "v9" },
          at,
          due: at + 86400000,
        };
      });
      const first = await a("ops", "delivery_check", {
        artifact: "report@web",
        version: "v1",
      });
      const second = await a("ops", "delivery_check", {
        artifact: "report",
        version: "web@v1",
      });
      assert.equal(first.registered, 2);
      assert.equal(second.registered, 2);
      assert.deepEqual(
        first.items.map((x: Obj) => x.issue).sort(),
        [i1, i3].sort(),
      );
      assert.deepEqual(
        second.items.map((x: Obj) => x.issue).sort(),
        [i2, i3].sort(),
      );
      assert.equal(
        first.items.some((x: Obj) => x.issue === i2),
        false,
      );
      assert.equal(
        second.items.some((x: Obj) => x.issue === i1),
        false,
      );
      for (const res of [first, second])
        for (const row of res.items) {
          assert.equal(row.state, "usable");
          assert.equal(Boolean(row.correction), false);
          assert.equal(row.correctionPending, false);
          assert.equal(row.correctionOwnerName, undefined);
        }
    },
  );
  await check("交付检查：部分无法确认时单独重查，不显示整体通过", async () => {
    const cUnknown = await dcClaim("缺少维度");
    const cOk = await dcClaim("正常");
    const iUnknown = await dcBind(cUnknown, "PARTIAL", "v1");
    const iOk = await dcBind(cOk, "PARTIAL", "v1");
    await change((st) => {
      st.claims[cUnknown].metric = "退出率口径";
    });
    const full = await a("ops", "delivery_check", {
      artifact: "PARTIAL",
      version: "v1",
    });
    assert.equal(full.registered, 2);
    assert.equal(full.needsAction, 1);
    assert.equal(full.allUsable, false);
    const by = (res: Obj) =>
      Object.fromEntries(res.items.map((x: Obj) => [x.issue, x]));
    assert.equal(by(full)[iUnknown].state, "unknown");
    assert.match(by(full)[iUnknown].reason, /缺少适用维度/);
    assert.equal(by(full)[iOk].state, "usable");
    // 未修复时单条重查仍为无法确认，不报通过
    const still = await a("ops", "delivery_check", {
      artifact: "PARTIAL",
      version: "v1",
      issue: iUnknown,
    });
    assert.equal(still.items.length, 1);
    assert.equal(still.items[0].state, "unknown");
    assert.equal(still.allUsable, false);
    await change((st) => {
      delete st.claims[cUnknown].metric;
    });
    const single = await a("ops", "delivery_check", {
      artifact: "PARTIAL",
      version: "v1",
      issue: iUnknown,
    });
    assert.equal(single.registered, 1);
    assert.equal(single.truncated, false);
    assert.equal(single.items.length, 1);
    assert.equal(single.items[0].issue, iUnknown);
    assert.equal(single.items[0].state, "usable");
    // 不在可见候选集内的记录与未登记同形，不泄露存在性
    const absent = await a("ops", "delivery_check", {
      artifact: "PARTIAL",
      version: "v1",
      issue: "I-not-mine",
    });
    assert.equal(absent.registered, 0);
    assert.equal(absent.needsAction, 0);
    assert.equal(absent.allUsable, false);
    assert.deepEqual(absent.items, []);
    const repaired = await a("ops", "delivery_check", {
      artifact: "PARTIAL",
      version: "v1",
    });
    assert.equal(repaired.registered, 2);
    assert.equal(repaired.needsAction, 0);
    assert.equal(repaired.allUsable, true);
    assert.deepEqual(
      repaired.items.map((x: Obj) => x.issue).sort(),
      [iOk, iUnknown].sort(),
    );
  });
  await check(
    "交付检查：未登记、全部不可见与部分不可见均不暴露数量或标题",
    async () => {
      const cAll = await dcClaim("全部不可见");
      const cMix = await dcClaim("部分隐藏");
      const cVisible = await dcClaim("部分可见");
      const iAll = await dcBind(cAll, "HIDE", "v1");
      const iMixHidden = await dcBind(cMix, "MIX", "v1");
      const iMixVisible = await dcBind(cVisible, "MIX", "v1");
      const rowAll = await read((st) => st.claims[cAll]);
      const rowMix = await read((st) => st.claims[cMix]);
      await change((st) => {
        st.claims[cAll].group = "测试组";
        st.claims[cMix].group = "测试组";
      });
      const hidden = await a("ops", "delivery_check", {
        artifact: "HIDE",
        version: "v1",
      });
      const nope = await a("ops", "delivery_check", {
        artifact: "未登记报告",
        version: "v0",
      });
      const shape = (x: Obj) => ({ ...x, checkedAt: 0, report: null });
      assert.deepEqual(shape(hidden), shape(nope));
      assert.equal(hidden.registered, 0);
      assert.equal(hidden.needsAction, 0);
      assert.equal(hidden.allUsable, false);
      assert.deepEqual(hidden.items, []);
      const hiddenText = JSON.stringify(hidden);
      for (const secret of [
        cAll,
        rowAll.neutralTitle,
        rowAll.body,
        rowAll.limits,
        rowAll.refs[0],
        iAll,
      ].filter((x): x is string => !!x))
        assert.ok(
          !hiddenText.includes(secret),
          "全部不可见记录泄露：" + secret,
        );
      const mix = await a("ops", "delivery_check", {
        artifact: "MIX",
        version: "v1",
      });
      assert.equal(mix.registered, 1);
      assert.equal(mix.needsAction, 0);
      assert.equal(mix.items.length, 1);
      assert.equal(mix.items[0].issue, iMixVisible);
      const mixText = JSON.stringify(mix);
      for (const secret of [
        cMix,
        rowMix.neutralTitle,
        rowMix.body,
        rowMix.limits,
        iMixHidden,
      ].filter((x): x is string => !!x))
        assert.ok(!mixText.includes(secret), "部分不可见记录泄露：" + secret);
      // 作用域是本人记录：其他人检查同一报告得不到别人的记录
      const leadHeld = await a("lead", "delivery_check", {
        artifact: "MIX",
        version: "v1",
      });
      assert.equal(leadHeld.registered, 0);
      assert.deepEqual(leadHeld.items, []);
      assert.equal(leadHeld.allUsable, false);
      const list = await a("ops", "delivery_check", {});
      const reports = Object.fromEntries(
        list.reports.map((x: Obj) => [
          JSON.stringify([x.artifact, x.version]),
          x,
        ]),
      );
      assert.deepEqual(reports[JSON.stringify(["MIX", "v1"])], {
        artifact: "MIX",
        version: "v1",
        registered: 1,
        needsAction: 0,
      });
      assert.equal(reports[JSON.stringify(["HIDE", "v1"])], undefined);
    },
  );
  await check(
    "交付检查：只读不变，网页会话专属，影子口径不写审计",
    async () => {
      assert.ok(reads.includes("delivery_check"));
      assert.ok(!agentOps.includes("delivery_check"));
      await assert.rejects(
        a("ops", "delivery_check", {}, false, "client"),
        (e: { status?: number }) => e.status === 403,
      );
      await assert.rejects(
        a("ops", "delivery_check", { artifact: "X" }),
        (e: { status?: number }) => e.status === 400,
      );
      await assert.rejects(
        a("ops", "delivery_check", { version: "v1" }),
        (e: { status?: number }) => e.status === 400,
      );
      await assert.rejects(
        a("ops", "delivery_check", { issue: "I-x" }),
        (e: { status?: number }) => e.status === 400,
      );
      const configure = (deprecated: boolean, contractMode: string) =>
        a("lead", "configure_metric", {
          ...dcCatalog,
          deprecated,
          contractMode,
        });
      await configure(false, "strict");
      const cContract = await dcClaim("废弃口径", {
        metricContract: dcContract,
      });
      const cPlain = await dcClaim("普通");
      const iContract = await dcBind(cContract, "LEDGER", "v1", {
        metricContract: dcContract,
      });
      const iPlain = await dcBind(cPlain, "LEDGER", "v1");
      await configure(true, "strict");
      const at = Date.now();
      await change((st) => {
        st.disputes["D-dc-ledger"] = {
          id: "D-dc-ledger",
          claim: cPlain,
          reason: "可复现反例",
          state: "hold",
          owner: "qa",
          at,
        };
      });
      const snapshot = () =>
        read((st) => ({
          issues: values(st.issues)
            .map((r: Obj) => ({
              id: r.id,
              cited: r.cited,
              artifacts: r.artifacts,
              outcome: r.outcome,
              verified: r.verified,
              citedAt: r.citedAt,
            }))
            .sort((x, y) => x.id.localeCompare(y.id)),
          effects: values(st.effects).length,
          notices: values(st.notices).length,
          audit: values(st.audit).length,
          ops: values(st.ops).length,
        }));
      const before = await snapshot();
      const impactBefore = await a("ops", "impact");
      const list = await a("ops", "delivery_check", {});
      const detail = await a("ops", "delivery_check", {
        artifact: "LEDGER",
        version: "v1",
      });
      assert.ok(list.reports.length >= 1);
      assert.equal(detail.items.length, 2);
      const by = (res: Obj) =>
        Object.fromEntries(res.items.map((x: Obj) => [x.issue, x]));
      assert.equal(by(detail)[iContract].state, "verify");
      assert.match(by(detail)[iContract].reason, /指标契约/);
      assert.equal(by(detail)[iPlain].state, "verify");
      assert.match(by(detail)[iPlain].reason, /反例/);
      const single = await a("ops", "delivery_check", {
        artifact: "LEDGER",
        version: "v1",
        issue: iContract,
      });
      assert.equal(single.items.length, 1);
      assert.deepEqual(await snapshot(), before);
      assert.deepEqual(await a("ops", "impact"), impactBefore);
      // 影子模式：口径冲突不阻断取用，但交付检查仍要求核对，且只读检查不写影子审计
      await a("lead", "configure_metric", {
        ...dcCatalog,
        deprecated: true,
        contractMode: "shadow",
      });
      const auditBefore = await read((st) => values(st.audit).length);
      const shadow = await a("ops", "delivery_check", {
        artifact: "LEDGER",
        version: "v1",
      });
      assert.equal(
        shadow.items.find((x: Obj) => x.issue === iContract).state,
        "verify",
      );
      assert.equal(shadow.allUsable, false);
      assert.equal(await read((st) => values(st.audit).length), auditBefore);
    },
  );
  await check(
    "交付检查：外部来源 ACL 核对本人记录引用，不可用时不报通过",
    async () => {
      const evA = await dcEvidence("ACL甲");
      const evB = await dcEvidence("ACL乙");
      const cA = await dcClaim("ACL甲", { refs: [evA] });
      const cB = await dcClaim("ACL乙", { refs: [evB] });
      const iA = await dcBind(cA, "ACLREP", "v1");
      const iB = await dcBind(cB, "ACLREP", "v1");
      await synced();
      const asked: string[][] = [];
      flags.sourceCheck = async (_u, refs) => {
        asked.push(refs.map((x) => x.id));
        return Object.fromEntries(refs.map((x) => [x.id, true]));
      };
      const ok = await a("ops", "delivery_check", {
        artifact: "ACLREP",
        version: "v1",
      });
      assert.equal(ok.allUsable, true);
      assert.ok(asked.flat().includes(evA));
      assert.ok(asked.flat().includes(evB));
      flags.sourceCheck = async () => {
        throw Error("offline");
      };
      await assert.rejects(
        a("ops", "delivery_check", { artifact: "ACLREP", version: "v1" }),
        (e: { status?: number }) => e.status === 503,
      );
      // ACL 拒绝时按不可见略去，不暴露数量，也不把其余记录当作整体通过
      flags.sourceCheck = async (_u, refs) =>
        Object.fromEntries(refs.map((x) => [x.id, x.id !== evA]));
      const denied = await a("ops", "delivery_check", {
        artifact: "ACLREP",
        version: "v1",
      });
      assert.equal(denied.registered, 1);
      assert.equal(denied.items.length, 1);
      assert.equal(denied.items[0].issue, iB);
      assert.equal(denied.items[0].state, "usable");
      assert.equal(
        denied.items.some((x: Obj) => x.issue === iA),
        false,
      );
      assert.equal(JSON.stringify(denied).includes(cA), false);
    },
  );
  await check(
    "交付检查页面（390）：四类状态、打开固化版、进入纠错、复制清单、单条重查与失败重试",
    async () => {
      const evU = await dcEvidence("可用");
      const evH = await dcEvidence("反例");
      const evB = await dcEvidence("撤回");
      const evM = await dcEvidence("缺维度");
      const cU = await dcClaim("可用", { refs: [evU] });
      const cH = await dcClaim("反例", { refs: [evH] });
      const cB = await dcClaim("撤回", { refs: [evB] });
      const cM = await dcClaim("缺维度", { refs: [evM] });
      const iU = await dcBind(cU, "BROWSER", "v1");
      const iH = await dcBind(cH, "BROWSER", "v1");
      const iB = await dcBind(cB, "BROWSER", "v1");
      const iM = await dcBind(cM, "BROWSER", "v1");
      const at = Date.now();
      await change((st) => {
        st.disputes["D-dc-browser"] = {
          id: "D-dc-browser",
          claim: cH,
          reason: "可复现反例",
          state: "hold",
          owner: "qa",
          at,
        };
        st.claims[cM].metric = "退出率口径";
      });
      await a("dev", "withdraw_source", {
        id: evB,
        reason: "原件撤回核对",
        confirmCascade: true,
      });
      await tick(db);
      await tick(db);
      const { effects } = await a("ops", "impact");
      assert.equal(effects.length, 1);
      const effect = effects[0];
      assert.deepEqual(effect.targetDetails, {
        kind: "artifact",
        artifact: "BROWSER",
        version: "v1",
      });
      await change((st) => {
        st.effects[effect.id].proof = "纠错凭据甲";
      });
      const claimRows = await read((st) =>
        [cU, cH, cB, cM].map((k) => ({
          id: k,
          body: st.claims[k].body,
          limits: st.claims[k].limits,
          title: st.claims[k].neutralTitle,
        })),
      );
      const page = await s.login("ops", 390);
      try {
        await page.goto(s.origin + "/#impact");
        const panel = page.getByRole("region", { name: "按交付物检查" });
        await panel.waitFor();
        await panel
          .getByText(
            "只覆盖当前可查的已登记引用；只读检查，不修改报告、引用、纠错或通知。",
            { exact: true },
          )
          .waitFor();
        const report = panel.getByRole("button", { name: /编号：\s*BROWSER/ });
        await report.waitFor();
        await report
          .getByText("已登记 4 · 需处理 3", { exact: true })
          .waitFor();
        await report.click();
        const target = panel.getByTestId("delivery-target");
        await target
          .getByText("已登记的关联数 4 · 需处理数 3", { exact: true })
          .waitFor();
        await target
          .getByText("上次检查时间：尚未检查", { exact: true })
          .waitFor();
        const responsePromise = page.waitForResponse(
          (r) =>
            r.url().endsWith("/api/delivery_check") &&
            r.status() === 200 &&
            (r.request().postDataJSON() as Obj)?.artifact === "BROWSER",
        );
        await panel.getByRole("button", { name: "检查", exact: true }).click();
        const result = await (await responsePromise).json();
        const resultBox = panel.getByTestId("delivery-result");
        await resultBox.waitFor();
        await resultBox
          .getByText("可继续使用 1 · 需核对 1 · 已失效 1 · 无法确认 1", {
            exact: true,
          })
          .waitFor();
        await resultBox
          .getByText("有 3 条需处理/核对，未通过检查", { exact: true })
          .waitFor();
        await resultBox
          .getByText("未全部核对，不能视为通过", { exact: true })
          .waitFor();
        assert.equal(
          await panel.getByText("全部可继续使用", { exact: true }).count(),
          0,
        );
        const card = (k: string) =>
          resultBox.locator('article[data-check-issue="' + k + '"]');
        for (const [k, state, chip, reason, next] of [
          [cU, "usable", "可继续使用", "当前依据有效", "可继续使用，无需处理"],
          [
            cH,
            "verify",
            "需核对",
            "存在可复现反例争议（已暂停发放）",
            "跟进反例争议处理，处理完成前不要作为交付依据",
          ],
          [
            cB,
            "invalid",
            "已失效",
            "原始依据已撤回或凭证不符（已暂停发放）",
            "停止在交付中引用，核对原始依据或重新取用",
          ],
          [
            cM,
            "unknown",
            "无法确认",
            "当前任务缺少适用维度",
            "补充任务维度后重查",
          ],
        ] as [string, string, string, string, string][]) {
          const box = card(k);
          assert.equal(await box.getAttribute("data-check-state"), state);
          await box.getByText(chip, { exact: true }).waitFor();
          await box.getByText(reason, { exact: true }).waitFor();
          await box.getByText("下一步：" + next, { exact: true }).waitFor();
          await box.getByText("完整版本编号", { exact: true }).waitFor();
          assert.ok((await box.textContent())!.includes(k));
        }
        // 复制清单：授权内链接与固定模板，不含正文、限制、发放记录编号或纠错凭据
        await page.evaluate(
          'window.__copied = ""; Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: function (t) { window.__copied = t; return Promise.resolve(); } } });',
        );
        await resultBox
          .getByRole("button", { name: "复制清单", exact: true })
          .click();
        await page.waitForFunction(
          'typeof window.__copied === "string" && window.__copied.length > 0',
        );
        const copied = (await page.evaluate("window.__copied")) as string;
        assert.ok(copied.includes("交付前引用检查清单"));
        assert.ok(copied.includes("检查时间：" + dcStamp(result.checkedAt)));
        assert.ok(copied.includes("报告编号：BROWSER"));
        assert.ok(copied.includes("报告版本：v1"));
        assert.ok(copied.includes("覆盖范围：只覆盖当前可查的已登记引用"));
        for (const label of [
          "[可继续使用]",
          "[需核对]",
          "[已失效]",
          "[无法确认]",
        ])
          assert.ok(copied.includes(label), label);
        assert.ok(
          copied.includes(
            "#k/" + encodeURIComponent(cU.split("@")[0]) + "/revisions/1",
          ),
        );
        for (const forbidden of [
          iU,
          iH,
          iB,
          iM,
          effect.id,
          "纠错凭据甲",
          "仅适用于产品 A",
          "Bearer",
          "wb_",
          ...claimRows.flatMap((x) => [x.body, x.limits, x.title || ""]),
        ])
          assert.ok(
            !copied.includes(forbidden),
            "复制清单不应含：" + forbidden,
          );
        // 进入已有纠错事项：定位并高亮当前纠错卡片
        await resultBox
          .getByRole("button", { name: "进入已有纠错事项", exact: true })
          .click();
        await page.waitForFunction(
          "(eid) => { const el = document.querySelector('[data-effect-id=\"' + eid + '\"]'); return !!el && el.classList.contains('dcLocated'); }",
          effect.id,
        );
        // 单条重查：只更新该条，其他条目不变，也不显示整体通过
        await change((st) => {
          delete st.claims[cM].metric;
        });
        await card(cM)
          .getByRole("button", { name: "重查", exact: true })
          .click();
        await card(cM).locator(".chip", { hasText: "可继续使用" }).waitFor();
        assert.equal(await card(cM).getAttribute("data-check-state"), "usable");
        assert.equal(await card(cH).getAttribute("data-check-state"), "verify");
        assert.equal(
          await card(cB).getAttribute("data-check-state"),
          "invalid",
        );
        assert.equal(await (await card(cH).textContent())!.includes(cH), true);
        await resultBox
          .getByText("可继续使用 2 · 需核对 1 · 已失效 1 · 无法确认 0", {
            exact: true,
          })
          .waitFor();
        assert.equal(
          await panel.getByText("全部可继续使用", { exact: true }).count(),
          0,
        );
        await s.shot(page, "delivery-check");
        // 接口失败：显示错误与重新检查，不出现通过字样；解除后重试成功
        let failOnce = true;
        await page.route("**/api/delivery_check", async (route) => {
          if (failOnce) {
            failOnce = false;
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ message: "检查服务暂不可用" }),
            });
            return;
          }
          await route.continue();
        });
        await panel.getByRole("button", { name: "检查", exact: true }).click();
        const errorBox = panel.getByTestId("delivery-error");
        await errorBox.waitFor();
        await errorBox.getByText(/检查失败：检查服务暂不可用/).waitFor();
        assert.equal(await panel.getByTestId("delivery-result").count(), 0);
        const failedText = await panel.innerText();
        assert.ok(!failedText.includes("可继续使用"));
        assert.ok(!failedText.includes("未通过检查"));
        await page.unroute("**/api/delivery_check");
        await errorBox
          .getByRole("button", { name: "重新检查", exact: true })
          .click();
        await resultBox.waitFor();
        await resultBox
          .getByText("可继续使用 2 · 需核对 1 · 已失效 1 · 无法确认 0", {
            exact: true,
          })
          .waitFor();
        // 打开固化版：跳到授权内固化版本地址
        await card(cU)
          .getByRole("button", { name: "打开固化版", exact: true })
          .click();
        await page.waitForURL(
          (u) =>
            u.hash ===
            "#k/" + encodeURIComponent(cU.split("@")[0]) + "/revisions/1",
        );
      } finally {
        await page.close();
      }
    },
  );
  await check(
    "静态资源独立缓存，HTML 与 MCP 响应保持私有且含防护头",
    async () => {
      const file = readdirSync("dist/assets").find((x) => x.endsWith(".js"));
      const asset = await fetch(s.origin + "/assets/" + file);
      assert.ok(asset.headers.get("cache-control")?.includes("immutable"));
      const entry = await fetch(s.origin);
      assert.ok(entry.headers.get("cache-control")?.includes("no-store"));
      const init = await fetch(s.origin + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer ops",
          "Content-Type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
        }),
      });
      assert.equal(init.status, 200);
      assert.equal(init.headers.get("x-content-type-options"), "nosniff");
      assert.ok(
        init.headers.get("content-security-policy") &&
          init.headers.get("referrer-policy"),
      );
      assert.ok(init.headers.get("cache-control")?.includes("no-store"));
    },
  );
  passed = true;
} finally {
  writeFileSync(
    ".artifacts/governance.json",
    JSON.stringify({ passed, checks }, null, 2),
  );
  await s.stop();
}
