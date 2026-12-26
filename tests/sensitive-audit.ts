import assert from "node:assert/strict";
import type { sandbox } from "./sandbox.ts";
import { hash, type Obj } from "../packages/domain/model.ts";
import { auditHookFailures } from "../packages/db/telemetry.ts";

export async function sensitiveAudit(s: Awaited<ReturnType<typeof sandbox>>) {
  const { api, db, flags, origin } = s;
  const records = async () =>
    (
      await db.pool.query(
        "select body from journal where tenant=$1 and kind='audit' and body->>'kind'='sensitive_admin_action'",
        [db.tenant],
      )
    ).rows.map((row) => row.body as Obj);
  const initial = (await records()).length;
  const now = Date.now();
  const reason =
    '人工核查 token=hidden-cookie wb_session=hidden-https; "wb_lan_4397": "hidden-lan" ' +
    "核".repeat(130);
  const calls = [
    [
      "traffic_decide",
      { employee: "ops", level: "normal", reason },
      "ops",
      "normal",
    ],
    [
      "configure_space",
      { id: "GAME-DEV", description: "仅用于测试的空间说明" },
      "GAME-DEV",
      "upsert",
    ],
    [
      "channels",
      {
        product: "A",
        moderate: true,
        pauseAgents: false,
        pauseRelay: true,
        shareMode: "strict",
      },
      "A",
      "moderate=true,pauseAgents=false,pauseRelay=true,shareMode=strict",
    ],
    ["freeze", { product: "A", enabled: true }, "A", "freeze"],
  ] as const;
  const realFetch = globalThis.fetch;
  const hook = "https://audit.invalid/hidden-url";
  const env = {
    WB_METRICS_TOKEN: process.env.WB_METRICS_TOKEN,
    WB_AUDIT_WEBHOOK_URL: process.env.WB_AUDIT_WEBHOOK_URL,
  };
  const sink: Obj[] = [],
    sent: Obj[] = [];
  const endpoint = origin + "/admin/sensitive-audit";
  const session = async (uid: string) => {
    const response = await realFetch(origin + "/auth/demo", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ uid }),
    });
    assert.equal(response.status, 200);
    return response.headers.get("set-cookie")!.split(";")[0];
  };
  const cookie = await session("lead");
  const read = async (query = "") => {
    const response = await realFetch(endpoint + query, { headers: { cookie } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.doesNotMatch(body, /hidden-|仅用于测试的空间说明/);
    return JSON.parse(body) as {
      items: Obj[];
      next: string | null;
      failures: { count: number; lastAt: number | null };
    };
  };
  const token = "synthetic-test-metrics-token";
  const failed = async () => {
    const response = await realFetch(origin + "/metrics", {
      headers: { authorization: "Bearer " + token },
    });
    assert.equal(response.status, 200);
    return Number(
      (await response.text()).match(
        /^wanba_community_audit_hook_failed_count (\d+)$/m,
      )?.[1] ?? 0,
    );
  };
  let mode = "none";
  try {
    process.env.WB_METRICS_TOKEN = token;
    delete process.env.WB_AUDIT_WEBHOOK_URL;
    flags.now = () => now;
    globalThis.fetch = async (url, init) => {
      if (url !== hook) throw Error("非模拟审计地址");
      sent.push(JSON.parse(String(init!.body)));
      if (mode === "timeout")
        throw new DOMException("模拟超时", "TimeoutError");
      if (mode === "network") throw new TypeError("模拟网络中断");
      return new Response("hidden-response", {
        status: mode === "500" ? 500 : 200,
      });
    };
    const start = await failed();
    assert.notEqual((await realFetch(origin + "/metrics")).status, 200);
    const ids: string[] = [];
    for (mode of ["none", "500", "timeout", "success"]) {
      if (mode !== "none") {
        process.env.WB_AUDIT_WEBHOOK_URL = hook;
        flags.auditSink = (e) => sink.push(e);
      }
      for (const [op, params, target, action] of calls) {
        const request = mode + "-" + op;
        await api("lead", op, { ...params, request });
        const id = "sa-" + hash(["lead", "browser", "", op, request].join("|"));
        ids.push(id);
        const rows = await records();
        assert.equal(
          rows.length,
          initial + ids.length,
          "每个操作均写入敏感审计",
        );
        const row = rows.find((x) => x.id === id);
        assert.deepEqual(row, {
          id,
          at: now,
          kind: "sensitive_admin_action",
          op,
          uid: "lead",
          client: "browser",
          target,
          action,
          reason:
            op === "traffic_decide"
              ? (
                  "人工核查 [redacted] [redacted]; [redacted] " +
                  "核".repeat(130)
                ).slice(0, 120)
              : "",
        });
        if (mode !== "none") {
          assert.deepEqual(sink.at(-1), {
            ...row,
            at: new Date(now).toISOString(),
          });
          assert.deepEqual(sent.at(-1), sink.at(-1));
        }
      }
      const expected = mode === "none" ? 0 : mode === "500" ? 4 : 8;
      assert.equal(await failed(), start + expected);
      const { failures } = await read();
      assert.equal(failures.count, expected);
      if (expected) assert.ok(failures.lastAt && failures.lastAt >= now);
      else assert.equal(failures.lastAt, null);
    }
    assert.equal(sent.length, 12);
    assert.deepEqual(auditHookFailures("another"), { count: 0, lastAt: null });

    const change = () =>
      api("lead", "freeze", {
        product: "A",
        enabled: false,
        request: "retry-freeze",
      });
    flags.fail = (op) => op === "freeze";
    await assert.rejects(change(), (err: Obj) => err.code === "commit_failed");
    assert.equal((await records()).length, initial + ids.length);
    assert.equal(await s.read((st) => st.policies.A.frozen), true);
    assert.equal(sent.length, 12);
    assert.equal(sink.length, 12);

    // On retry a concurrent writer has already committed the same request.
    // The first attempt's pending notification must not escape the replay.
    mode = "network";
    flags.fail = (op) => {
      if (op !== "freeze") return false;
      delete flags.fail;
      flags.beforeLock = async () => {
        delete flags.beforeLock;
        await change();
      };
      throw Object.assign(Error("模拟事务重试"), { code: "40001" });
    };
    await change();
    await change();
    assert.equal((await records()).length, initial + ids.length + 1);
    assert.equal(await s.read((st) => st.policies.A.frozen), false);
    assert.equal(sent.length, 13);
    assert.equal(sink.length, 13);
    assert.equal(await failed(), start + 9);
    assert.equal((await read()).failures.count, 9);

    const first = await read();
    assert.equal(first.items.length, 10);
    assert.ok(first.next);
    const second = await read("?cursor=" + encodeURIComponent(first.next));
    const entries = [...first.items, ...second.items];
    assert.equal(entries.length, initial + 17);
    assert.equal(new Set(entries.map((x) => x.id)).size, entries.length);
    assert.ok(entries.every((x) => x.kind === "sensitive_admin_action"));
    assert.deepEqual(
      entries.slice(0, 17).map((x) => x.id),
      [...ids, sent.at(-1)!.id].sort().reverse(),
    );

    // Force a real archive move for the original receipt and its event.
    await db.pool.query(
      "update journal set body=jsonb_set(body,'{at}','1') where tenant=$1 and id in ($2,$3)",
      [db.tenant, ids[0], ids[0].slice(3)],
    );
    await db.maintain(30, false);
    assert.ok(!(await records()).some((x) => x.id === ids[0]));
    await api("lead", "traffic_decide", {
      ...calls[0][1],
      request: "none-traffic_decide",
    });
    assert.equal(sent.length, 13);
    await db.pool.query(
      "insert into journal(tenant,kind,id,body) select 'another',kind,id,body from journal_archive where tenant=$1 and id=$2",
      [db.tenant, ids[0]],
    );
    const fromArchive = await read("?uid=lead&target=ops");
    assert.equal(fromArchive.items.length, 4);
    assert.equal(fromArchive.items.at(-1)!.id, ids[0]);
    assert.equal((await read("?uid=ops&target=ops")).items.length, 0);
    assert.equal((await read("?target=GAME-DEV")).items.length, 4);
    assert.equal((await read("?uid=ops")).items.length, 0);
    mode = "success";
    for (const id of ["wb_design", "wb_product"]) {
      await api("lead", "configure_space", {
        id,
        name: "合成测试空间",
        description: "验证管理轨迹精确查询",
        subtopics: ["审计"],
      });
      const rows = (await records()).filter((row) => row.target === id);
      assert.equal(rows.length, 1, id);
      assert.deepEqual((await read("?target=" + id)).items, rows);
      assert.equal(sink.at(-1)!.target, id);
      assert.equal(sent.at(-1)!.target, id);
    }
    assert.equal(
      (await realFetch(endpoint + "?cursor=oops", { headers: { cookie } }))
        .status,
      400,
    );
    assert.equal((await realFetch(endpoint)).status, 401);
    assert.equal(
      (
        await realFetch(endpoint, {
          headers: { authorization: "Bearer leadbot" },
        })
      ).status,
      401,
    );
    assert.equal(
      (await realFetch(endpoint, { headers: { cookie: await session("ops") } }))
        .status,
      403,
    );
    await s.change((st) => {
      st.people.lead.admin = false;
    });
    assert.equal(
      (await realFetch(endpoint, { headers: { cookie } })).status,
      403,
    );
  } finally {
    globalThis.fetch = realFetch;
    for (const [name, value] of Object.entries(env))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    delete flags.auditSink;
    delete flags.now;
    delete flags.fail;
    delete flags.beforeLock;
  }
}
