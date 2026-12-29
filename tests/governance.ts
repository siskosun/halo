import { liveSourceSql } from "../packages/db/discovery-projection.ts";
import { previewWithdraw, sourceLive } from "../packages/domain/knowledge.ts";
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
