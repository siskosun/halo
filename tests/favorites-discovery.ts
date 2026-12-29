import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { hash, put, type Obj } from "../packages/domain/model.ts";
import {
  agentOps,
  descriptions,
  reads,
} from "../packages/contracts/actions.ts";

const s = await sandbox({ shareMode: "light" });
const { api: a, origin, seedData } = s;

const results: string[] = [];
async function run(name: string, fn: () => Promise<void>) {
  await fn();
  results.push(name);
  console.log("OK", name);
}

const cnDigits = [
  "零",
  "一",
  "二",
  "三",
  "四",
  "五",
  "六",
  "七",
  "八",
  "九",
  "十",
  "十一",
  "十二",
  "十三",
  "十四",
  "十五",
];
const space = "GAME-DEV";

async function makeCommonsSeries(tag: number, label: string) {
  const ev = await a("dev", "evidence", {
    task: "dev-A-R7",
    source: "FD-LIGHT-" + tag,
    revision: "1",
    run: "run-fd-light-" + tag,
    locator: "收藏发现域测试来源",
    body: "收藏发现域原始依据 " + tag,
  });
  const series = "FD-LIGHT-SERIES-" + tag;
  const subtopic = await s.read(
    (st) =>
      ((st.policies as Obj)[space]?.subtopics as string[] | undefined)?.[0] ||
      "通用",
  );
  await s.change((st) => {
    const pol = (st.policies as Obj)[space];
    pol.shareMode = "light";
    pol.spaceKind = "commons";
    pol.archived = false;
    pol.frozen = false;
    pol.openToAll = true;
    st.policies.system.lastSync = Date.now();
    const base = structuredClone(st.claims[seedData.claim as string]) as Obj;
    put(st, "claims", {
      ...base,
      id: series + "@v1",
      series,
      version: 1,
      product: space,
      release: "Unity",
      kind: "method",
      state: "shared",
      spaceKind: "commons",
      subtopic,
      group: undefined,
      privateTo: undefined,
      relatedSpaces: [],
      channel: undefined,
      metric: undefined,
      cohort: undefined,
      reviewedBy: undefined,
      refs: [ev.id],
      roots: [ev.id],
      parents: [],
      mentions: [],
      rebuts: [],
      body: `轻量公共收藏样本${label}：去标识核对流程与适用边界说明`,
      neutralTitle: `轻量公共收藏方法${cnDigits[tag] || label}`,
      at: 1_795_000_000_000 + tag * 1000,
    } as any);
  });
  return {
    series,
    evId: ev.id as string,
    subtopic,
    title: `轻量公共收藏方法${cnDigits[tag] || label}`,
  };
}

try {
  await run(
    "FD-01 公共经验 shareMode light 无任务收藏且 search_commons/list_spaces 计数排序与任务数不变",
    async () => {
      const items = [
        await makeCommonsSeries(1, "一"),
        await makeCommonsSeries(2, "二"),
        await makeCommonsSeries(3, "三"),
      ];
      const browseGrant = await a("ops", "delegate", {
        agent: "fd01-browse-reader",
        commonsOnly: true,
        abilities: ["search_commons", "list_spaces"],
        expires: Date.now() + 3600000,
      });
      const callTok = async (op: string, b: Obj = {}) => {
        const r = await s.http(browseGrant.token, op, b);
        assert.equal(r.status, 200, op + " " + JSON.stringify(r.body));
        return r.body;
      };
      const poolFilter = { product: space, subtopic: items[0].subtopic };
      const snapshot = async () => ({
        webPool: await a("ops", "search_commons", {
          ...poolFilter,
          mode: "browse",
          view: "card",
          limit: 30,
        }),
        webDefault: await a("ops", "search_commons", {
          product: space,
          limit: 30,
        }),
        webSpaces: await a("ops", "list_spaces", { spaceKind: "commons" }),
        tokBrowse: await callTok("search_commons", {
          ...poolFilter,
          mode: "browse",
          view: "card",
          limit: 30,
        }),
        tokDefault: await callTok("search_commons", {
          product: space,
          limit: 30,
        }),
        tokSpaces: await callTok("list_spaces", { spaceKind: "commons" }),
      });
      const before = await snapshot();
      assert.ok(
        (before.webPool as Obj).total >= items.length,
        "公共浏览池包含新建轻量经验",
      );
      const countsBefore = await s.read((st) => ({
        tasks: Object.keys(st.tasks).length,
        favorites: Object.keys(st.favorites).length,
        issues: Object.keys(st.issues).length,
        effects: Object.keys(st.effects).length,
      }));
      const homeTasksBefore = (await a("ops", "home")).tasks.length;

      // 无任务上下文收藏（不带 task 参数）。
      for (const it of items) {
        const saved: any = await a("ops", "save_favorite", {
          series: it.series,
          rev: 1,
          enabled: true,
        });
        assert.equal(saved.state, "saved");
        assert.equal(saved.savedVersion, 1);
        assert.equal(saved.duplicate, false);
      }
      const listed: any = await a("ops", "list_favorites", {
        series: items.map((x) => x.series),
      });
      assert.equal(listed.total, items.length);
      assert.ok(listed.items.every((x: Obj) => x.accessible === true));
      const listRepeat: any = await a("ops", "list_favorites", {});
      assert.equal(listRepeat.total, items.length);

      const after = await snapshot();
      assert.deepEqual(
        after,
        before,
        "收藏与查看收藏不得改变公共搜索与空间计数排序",
      );
      const countsAfter = await s.read((st) => ({
        tasks: Object.keys(st.tasks).length,
        favorites: Object.keys(st.favorites).length,
        issues: Object.keys(st.issues).length,
        effects: Object.keys(st.effects).length,
      }));
      assert.equal(countsAfter.tasks, countsBefore.tasks, "收藏不得创建任务");
      assert.equal(
        countsAfter.favorites,
        countsBefore.favorites + items.length,
      );
      assert.equal(countsAfter.issues, countsBefore.issues);
      assert.equal(countsAfter.effects, countsBefore.effects);
      assert.equal((await a("ops", "home")).tasks.length, homeTasksBefore);

      // list_favorites 纯只读：不新增 ops 收据或审计。
      const roBefore = await s.read((st) => ({
        ops: Object.keys(st.ops).length,
        audit: Object.keys(st.audit).length,
      }));
      await a("ops", "list_favorites", {});
      await a("ops", "list_favorites", { limit: 5, offset: 0 });
      const roAfter = await s.read((st) => ({
        ops: Object.keys(st.ops).length,
        audit: Object.keys(st.audit).length,
      }));
      assert.deepEqual(roAfter, roBefore);
    },
  );

  await run(
    "FD-02 save_favorite/list_favorites 不进 agentOps/descriptions/MCP/tools/OAuth scope，Agent 与 delegate 受限",
    async () => {
      assert.ok(!agentOps.includes("save_favorite"));
      assert.ok(!agentOps.includes("list_favorites"));
      assert.ok(!("save_favorite" in descriptions));
      assert.ok(!("list_favorites" in descriptions));
      assert.ok(reads.includes("list_favorites"));
      assert.ok(!reads.includes("save_favorite"));

      const mcpTools: string[] = await s.mcp("ops", "tools");
      assert.ok(Array.isArray(mcpTools) && mcpTools.length > 0);
      assert.ok(!mcpTools.includes("save_favorite"));
      assert.ok(!mcpTools.includes("list_favorites"));

      const toolsRes = await fetch(origin + "/tools", {
        headers: { authorization: "Bearer ops" },
      });
      assert.equal(toolsRes.status, 200);
      const httpTools = (await toolsRes.json()) as string[];
      assert.ok(Array.isArray(httpTools) && httpTools.length > 0);
      assert.ok(!httpTools.includes("save_favorite"));
      assert.ok(!httpTools.includes("list_favorites"));

      const oauthMeta = await (
        await fetch(origin + "/.well-known/oauth-authorization-server")
      ).json();
      const scopes: string[] = oauthMeta.scopes_supported || [];
      assert.ok(scopes.length > 0);
      for (const sc of scopes) {
        assert.ok(sc !== "save_favorite" && sc !== "list_favorites");
        assert.ok(
          !sc.endsWith(":save_favorite") && !sc.endsWith(":list_favorites"),
        );
      }

      const targetSeries = "FD-LIGHT-SERIES-1";
      for (const op of ["save_favorite", "list_favorites"]) {
        const robotCall = await s.http("ops", op, { series: targetSeries });
        assert.equal(
          robotCall.status,
          403,
          "robot Bearer 调 " + op + " 必须 403",
        );
      }

      const delegated = await a("ops", "delegate", {
        agent: "fd02-limited-agent",
        commonsOnly: true,
        abilities: ["search_commons", "list_spaces"],
        expires: Date.now() + 3600000,
      });
      const delTools = await (
        await fetch(origin + "/tools", {
          headers: { authorization: "Bearer " + delegated.token },
        })
      ).json();
      assert.ok(!delTools.includes("save_favorite"));
      assert.ok(!delTools.includes("list_favorites"));
      for (const op of ["save_favorite", "list_favorites"]) {
        const r = await s.http(delegated.token, op, {
          series: targetSeries,
        });
        assert.equal(r.status, 403, "委托 token 调 " + op + " 必须 403");
      }

      for (const ability of ["save_favorite", "list_favorites"]) {
        await assert.rejects(
          a("ops", "delegate", {
            agent: "fd02-grant-" + ability,
            commonsOnly: true,
            abilities: ["search_commons", ability],
            expires: Date.now() + 3600000,
          }),
          (e: any) => e.status === 422,
          "delegate 授予 " + ability + " 应被 422 拒绝",
        );
      }
    },
  );

  await run(
    "FD-03 收藏不改变推荐 topKnowledge/reuseCount、公共搜索排序、traffic 与 impact 复用引用",
    async () => {
      const extra = [
        await makeCommonsSeries(4, "四"),
        await makeCommonsSeries(5, "五"),
        await makeCommonsSeries(6, "六"),
      ];
      const reuseProjection = (m: Obj) => ({
        topKnowledge: (m.topKnowledge as Obj[]).map((x) => ({
          id: x.id,
          reuseCount: x.reuseCount,
        })),
        galaxyReuse: (m.galaxies as Obj[]).map((g) => ({
          id: g.id,
          reuseCount: g.reuseCount,
          planets: ((g.planets as Obj[]) || []).map((p) => ({
            id: p.id,
            reuseCount: p.reuseCount,
          })),
        })),
      });
      const mapBefore: Obj = await a("ops", "community_map", {
        dimension: "product",
      });
      const searchBefore = await a("ops", "search_commons", {
        product: space,
        limit: 30,
      });
      const browseBefore = await a("ops", "search_commons", {
        mode: "browse",
        product: space,
        limit: 30,
      });
      const trafficBefore = await a("ops", "traffic_status", {});
      const impactBefore = await a("ops", "impact", {});
      const ledgerBefore = await s.read((st) => ({
        issues: Object.keys(st.issues).sort(),
        effects: Object.keys(st.effects).sort(),
        notices: Object.keys(st.notices).length,
      }));

      for (const it of extra) {
        const r: any = await a("ops", "save_favorite", {
          series: it.series,
          enabled: true,
        });
        assert.equal(r.duplicate, false);
        const r2: any = await a("ops", "save_favorite", {
          series: it.series,
          enabled: true,
        });
        assert.equal(r2.duplicate, true);
        // 收藏确定性 id 与 hash 规则一致，不携带复用/推荐权重字段。
        const rec = await s.read((st) => st.favorites[r.id]);
        assert.equal(rec.id, hash("favorite|ops|" + it.series));
        assert.equal(rec.owner, "ops");
      }
      await a("ops", "list_favorites", { limit: 100 });
      await a("ops", "list_favorites", {
        series: extra.map((x) => x.series),
      });

      const mapAfter: Obj = await a("ops", "community_map", {
        dimension: "product",
      });
      assert.deepEqual(
        reuseProjection(mapAfter),
        reuseProjection(mapBefore),
        "收藏不得改变推荐 topKnowledge 与复用计数",
      );
      assert.deepEqual(
        await a("ops", "search_commons", { product: space, limit: 30 }),
        searchBefore,
      );
      assert.deepEqual(
        await a("ops", "search_commons", {
          mode: "browse",
          product: space,
          limit: 30,
        }),
        browseBefore,
      );
      assert.deepEqual(await a("ops", "traffic_status", {}), trafficBefore);
      assert.deepEqual(await a("ops", "impact", {}), impactBefore);
      const ledgerAfter = await s.read((st) => ({
        issues: Object.keys(st.issues).sort(),
        effects: Object.keys(st.effects).sort(),
        notices: Object.keys(st.notices).length,
      }));
      assert.deepEqual(ledgerAfter, ledgerBefore);
    },
  );

  console.log(`favorites-discovery checked ${results.length} passed`);
} finally {
  await s.stop();
}
