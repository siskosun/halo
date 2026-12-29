import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { sandbox } from "./sandbox.ts";
import { Store } from "../packages/db/store.ts";
import { canonical, values, type Obj } from "../packages/domain/model.ts";
import { sha256Bytes, utf16ToUtf8Range } from "../packages/domain/vouchers.ts";
import { acceptVoucherReceipt } from "../packages/adapters/review-gateway.ts";

const s = await sandbox(),
  {
    api: a,
    db,
    read,
    seedData: { common, e1, topic },
  } = s;
const task = (u: string) => u + "-A-R7";
const reason = "P0 第一批端到端验收核对";
const eq: typeof assert.equal = assert.equal,
  ok: typeof assert.ok = assert.ok;
const deny = (p: Promise<unknown>) =>
  assert.rejects(p, (e: any) =>
    [400, 401, 403, 404, 409, 422].includes(e.status),
  );

const results: Obj[] = [];
async function check(id: string, name: string, fn: () => Promise<void>) {
  await s.reset();
  const start = performance.now();
  let error: string | undefined;
  try {
    await fn();
  } catch (e: any) {
    error = e.stack;
    console.error(id, "FAIL", e.stack?.split("\n").slice(0, 8).join("\n"));
  }
  results.push({
    id,
    name,
    passed: !error,
    ms: Math.round(performance.now() - start),
    error,
  });
  if (!error) console.log(id, "OK", name);
}

const catalogArgs = {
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

const validContract = {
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

try {
  await check("OPT-002", "错片段凭证标记不符且禁止审批放行", async () => {
    const rawBody = "  原始行一\r\n新客🌟留存达标\r\n结束  ";
    const ev = await a("dev", "evidence", {
      task: task("dev"),
      source: "V-01",
      revision: "1",
      run: "r-v1",
      locator: "原始行二",
      body: "原始行一 新客留存达标 结束",
      rawBody,
      vouchers: [
        {
          tier: "excerpt_anchor",
          unit: "utf8_bytes",
          start: 2,
          end: 14,
          quote: "伪造内容",
        },
      ],
    });
    eq(ev.voucherStatus, "mismatch");
    const c = await a("dev", "propose", {
      ...common,
      refs: [ev.id],
      body: "该批次退出率满足要求。",
    });
    eq(c.voucherStatus, "mismatch");
    await deny(
      a("lead", "review", {
        id: c.id,
        decision: "approve",
        reason,
        neutralTitle: "退出率核验",
        scenario: "回归验证",
      }),
    );
  });

  await check(
    "OPT-004",
    "受限原文与附件凭证对无权方与外部客户端不泄露",
    async () => {
      const rawBody = "内部受控说明：仅内部读取。";
      const range = utf16ToUtf8Range(rawBody, 0, 6)!;
      const ev = await a("dev", "evidence", {
        task: task("dev"),
        source: "SEC-01",
        revision: "1",
        run: "sec-run",
        locator: "受控首段",
        body: rawBody,
        rawBody,
        restricted: true,
        vouchers: [
          {
            tier: "excerpt_anchor",
            unit: "utf8_bytes",
            start: range.start,
            end: range.end,
            quote: "内部受控说明",
          },
        ],
      });
      eq(ev.voucherStatus, "verified");
      const mine = await a("dev", "evidence_detail", { id: ev.id });
      eq(mine.vouchers.length, 1);
      const grant = (
        await a("dev", "delegate", {
          task: task("dev"),
          agent: "ext-bot",
          abilities: ["evidence_detail"],
          expires: Date.now() + 600000,
        })
      ).token;
      const extResp = await s.http(grant, "evidence_detail", { id: ev.id });
      ok([403, 404].includes(extResp.status));
      ok(!JSON.stringify(extResp.body).includes("内部受控说明"));
    },
  );

  await check("OPT-005", "真引文字面匹配不自动产生语义签认", async () => {
    const rawBody = "仅接口代码已合入，尚未执行端到端验证。";
    const range = utf16ToUtf8Range(rawBody, 0, 9)!;
    const ev = await a("dev", "evidence", {
      task: task("dev"),
      source: "LIT-01",
      revision: "1",
      run: "lit-run",
      locator: "首句",
      body: rawBody,
      rawBody,
    });
    const c = await a("dev", "propose", {
      ...common,
      refs: [ev.id],
      body: "退出率数据已可直接用于正式报告。",
      vouchers: [
        {
          tier: "excerpt_anchor",
          evidenceId: ev.id,
          unit: "utf8_bytes",
          start: range.start,
          end: range.end,
          quote: "仅接口代码已合入，",
          snapshotHash: sha256Bytes(rawBody),
        },
      ],
    });
    eq(c.voucherStatus, "verified");
    eq(c.state, "pending");
    const chk = await a("ops", "checkout_knowledge", {
      task: task("ops"),
      id: c.id,
    });
    eq(chk.can_cite, false);

    // Verify Ed25519 voucher-v1 gateway upgrades external_locator from self_reported -> verified
    const pair = generateKeyPairSync("ed25519");
    s.flags.trustedReview = {
      tenant: db.tenant,
      issuer: "voucher-lab",
      keyVersion: "v1",
      testOnly: true,
      publicKey: String(pair.publicKey.export({ type: "spki", format: "pem" })),
    };
    const quote = "原域受限文档第三段原文";
    const snapHash = sha256Bytes("原域完整文档字节流");
    const quoteHash = sha256Bytes(quote);
    const extEv = await a("dev", "evidence", {
      task: task("dev"),
      source: "EXT-01",
      revision: "2",
      run: "ext-run",
      locator: "原域第三段",
      body: "受限原件留在原域，仅登记最小摘要。",
      vouchers: [
        {
          tier: "external_locator",
          unit: "utf8_bytes",
          start: 10,
          end: 10 + Buffer.byteLength(quote, "utf8"),
          quote,
          snapshotHash: snapHash,
          quoteHash,
        },
      ],
    });
    eq(extEv.voucherStatus, "self_reported");
    const now = Date.now();
    const receiptBody = {
      tenant: db.tenant,
      template: "voucher-v1" as const,
      issuer: "voucher-lab",
      keyVersion: "v1",
      evidenceId: extEv.id,
      source: "EXT-01",
      revision: "2",
      snapshotHash: snapHash,
      unit: "utf8_bytes" as const,
      start: 10,
      end: 10 + Buffer.byteLength(quote, "utf8"),
      quoteHash,
      verifiedAt: now - 1000,
      expires: now + 600000,
      matched: true,
    };
    const sig = sign(
      null,
      Buffer.from(canonical(receiptBody)),
      pair.privateKey,
    ).toString("base64url");
    const upgraded = await acceptVoucherReceipt(db, receiptBody, sig);
    eq(upgraded.state, "verified");
    eq(upgraded.voucherStatus, "verified");
    // Replay is idempotent
    const replay = await acceptVoucherReceipt(db, receiptBody, sig);
    eq(replay.applied, false);
    // Semantic truth still NOT automatically approved
    const extClaim = await a("dev", "propose", {
      ...common,
      refs: [extEv.id],
      body: "凭原域字节核验也不能自动转正。",
    });
    eq(extClaim.state, "pending");
  });

  await check(
    "OPT-008",
    "去重键与聚合冲突在提交、检出、引用、绑定四节点联动校验，且目录不可变",
    async () => {
      const reg = await a("lead", "configure_metric", {
        ...catalogArgs,
        contractMode: "shadow",
      });
      eq(reg.id, "demo.d1@v1");
      eq(reg.state, "active");
      // 同版本不可原地修改口径
      await deny(
        a("lead", "configure_metric", {
          ...catalogArgs,
          unit: "percent",
        }),
      );
      // 影子模式：聚合改为 sum + 换去重键，四处均产出冲突报告并留影子审计
      const badContract = {
        ...validContract,
        inputs: [
          validContract.inputs[0],
          {
            ...validContract.inputs[1],
            aggregation: "sum",
            dedupKey: "session_id",
          },
        ],
      };
      const p1 = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "按新客留存口径核对本构建数据。",
        metricContract: badContract,
      });
      eq(p1.contractCheck.status, "conflict");
      ok(
        p1.contractCheck.issues.some(
          (i: Obj) => i.code === "aggregation_mismatch",
        ),
      );
      ok(
        p1.contractCheck.issues.some(
          (i: Obj) => i.code === "dedup_key_mismatch",
        ),
      );
      await a("lead", "review", {
        id: p1.id,
        decision: "approve",
        reason,
        neutralTitle: "新客留存核对",
        scenario: "留存口径分析",
      });
      const co = await a("ops", "checkout_knowledge", {
        task: task("ops"),
        id: p1.id,
      });
      eq(co.can_cite, true);
      eq(co.contractCheck.status, "conflict");
      const ci = await a("ops", "cite", { task: task("ops"), id: co.issue_id });
      eq(ci.contractCheck.status, "conflict");
      const bi = await a("ops", "bind_artifact", {
        task: task("ops"),
        id: co.issue_id,
        artifact: "RPT-METRIC-01",
        version: "v1",
      });
      eq(bi.contractCheck.status, "conflict");
      const shadowLogs = await read((st) =>
        values(st.audit).filter(
          (x) => x.op === "shadow_check" && x.kind === "metric_contract",
        ),
      );
      ok(shadowLogs.length >= 4);

      // 切换严格模式 + 废弃口径后：阻断提交、检出、引用和绑定
      await a("lead", "configure_metric", {
        ...catalogArgs,
        deprecated: true,
        contractMode: "strict",
      });
      await deny(
        a("dev", "propose", {
          ...common,
          refs: [e1],
          body: "严格模式下尝试提交已废弃口径。",
          metricContract: validContract,
        }),
      );
      const blockedCo = await a("ops", "checkout_knowledge", {
        task: task("ops"),
        id: p1.id,
      });
      eq(blockedCo.can_cite, false);
      eq(blockedCo.contractCheck.status, "conflict");
      await deny(a("ops", "cite", { task: task("ops"), id: co.issue_id }));
      await deny(
        a("ops", "bind_artifact", {
          task: task("ops"),
          id: co.issue_id,
          artifact: "RPT-METRIC-02",
          version: "v2",
        }),
      );

      // 同一旧凭证在重验、详情、登记和关联四个入口结论必须一致
      const blockedRv = await a("ops", "revalidate", {
        task: task("ops"),
        id: co.issue_id,
      });
      eq(blockedRv.can_cite, false);
      eq(blockedRv.contractCheck.status, "conflict");
      ok(
        blockedRv.contractCheck.issues.some(
          (i: Obj) => i.code === "deprecated_version",
        ),
      );
      ok(blockedRv.next.includes("口径"));
      const blockedPage = await a("ops", "inspect_knowledge", {
        task: task("ops"),
        id: p1.id,
        issue: co.issue_id,
      });
      eq(blockedPage.authorized, false);
      eq(blockedPage.can_cite, false);
      eq(blockedPage.content, undefined);
      ok(blockedPage.issueError.includes("指标契约"));

      // 影子模式保留告警：同一旧凭证仍可引用，但契约冲突照常提示
      await a("lead", "configure_metric", {
        ...catalogArgs,
        deprecated: true,
        contractMode: "shadow",
      });
      const shadowRv = await a("ops", "revalidate", {
        task: task("ops"),
        id: co.issue_id,
      });
      eq(shadowRv.can_cite, true);
      eq(shadowRv.contractCheck.status, "conflict");
      ok(
        shadowRv.contractCheck.issues.some(
          (i: Obj) => i.code === "deprecated_version",
        ),
      );

      // 严格模式下未废弃的口径仍可正常取用
      await a("lead", "configure_metric", {
        ...catalogArgs,
        metricId: "demo.d2",
        version: "v1",
        contractMode: "strict",
      });
      const v2 = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "按未废弃的口径核对本构建数据。",
        metricContract: { ...validContract, metricRef: "demo.d2@v1" },
      });
      await a("lead", "review", {
        id: v2.id,
        decision: "approve",
        reason,
        neutralTitle: "未废弃口径核对",
        scenario: "口径升级验收",
      });
      // 一方通过不能掩盖另一方冲突，未登记的请求版本也必须阻断。
      for (const [id, metricRef, status] of [
        [p1.id, "demo.d2@v1", "conflict"],
        [v2.id, "demo.d1@v1", "conflict"],
        [v2.id, "demo.unknown@v1", "unknown_version"],
      ]) {
        const args = {
          task: task("ops"),
          id,
          metricContract: { ...validContract, metricRef },
        };
        const refused = await a("ops", "checkout_knowledge", args);
        eq(refused.can_cite, false);
        eq(refused.contractCheck.status, status);
        await a("lead", "configure_metric", {
          ...catalogArgs,
          deprecated: true,
          contractMode: "shadow",
        });
        const both = await a("ops", "checkout_knowledge", args);
        eq(both.can_cite, true);
        eq(both.contractCheck.status, status);
        await a("lead", "configure_metric", {
          ...catalogArgs,
          deprecated: true,
          contractMode: "strict",
        });
        const rv = await a("ops", "revalidate", {
          task: args.task,
          id: both.issue_id,
        });
        eq(rv.can_cite, false);
        eq(rv.contractCheck.status, status);
        eq(
          (
            await a("ops", "inspect_knowledge", {
              task: args.task,
              id,
              issue: both.issue_id,
            })
          ).can_cite,
          false,
        );
      }
      const freshCo = await a("ops", "checkout_knowledge", {
        task: task("ops"),
        id: v2.id,
      });
      eq(freshCo.can_cite, true);
      eq(freshCo.contractCheck.status, "consistent");
      eq(
        (
          await a("ops", "revalidate", {
            task: task("ops"),
            id: freshCo.issue_id,
          })
        ).can_cite,
        true,
      );
      eq(
        (await a("ops", "cite", { task: task("ops"), id: freshCo.issue_id }))
          .contractCheck.status,
        "consistent",
      );
    },
  );

  await check(
    "ISSUE-86",
    "自带指标废弃后保留历史核验，严格模式排除当前复用",
    async () => {
      const configure = (contractMode: string, deprecated: boolean) =>
        a("lead", "configure_metric", {
          ...catalogArgs,
          contractMode,
          deprecated,
        });
      await configure("strict", false);
      const card = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "正式数据按七日窗口核对。",
        metricContract: validContract,
      });
      await a("lead", "review", {
        id: card.id,
        decision: "approve",
        reason,
        neutralTitle: "正式口径核对",
        scenario: "指标验收",
      });
      const t = task("ops");
      const take = async (claim = card.id) => {
        const { issue_id: id } = await a("ops", "checkout_knowledge", {
          task: t,
          id: claim,
        });
        await a("ops", "bind_artifact", {
          task: t,
          id,
          artifact: "report",
          version: "v1",
        });
        return id;
      };
      const report = (id: string) =>
        a("ops", "report_outcome", {
          task: t,
          id,
          outcome: "success",
          reason,
          proof: "口径核对完成",
        });
      const verify = (id: string) =>
        a("lead", "verify_outcome", { id, ok: true, reason });
      const lookup = async (status: string) =>
        (await a("ops", "search_knowledge", { task: t, status })).find(
          (x: Obj) => x.id === card.id,
        );
      const boards = async (n: number) => {
        const impact = await a("ops", "impact");
        eq(impact.current.reused, n);
        eq(impact.historicalVerified, 1);
        eq(impact.counts.reused, 1);
        const home = await a("lead", "community_map", { catalog: "reuse" });
        eq(home.stats.reusedTasks, n);
        eq(home.catalog.reuse.length, n);
        eq(home.stats.recent7d.reused, n);
        return impact;
      };
      const done = await take();
      await report(done);
      await verify(done);
      await boards(1);
      const pending = await take();
      await report(pending);
      const bound = await take();
      await configure("strict", true);
      const logs = () =>
        read(
          (st) =>
            values(st.audit).filter((r) => r.op === "shadow_check").length,
        );
      const before = await logs();
      eq(await lookup("usable"), undefined);
      const hit = await lookup("blocked");
      eq(hit.usable, false);
      eq(hit.taskFit, "contract_conflict");
      assert.match(hit.blockedReason, /指标契约/);
      const row = (await boards(0)).rows.find((x: Obj) => x.id === done);
      eq(row.status, "contract_conflict");
      eq(row.verified, true);
      eq(row.artifacts[0].artifact, "report");
      eq(await logs(), before);
      const conflict = (e: any) => e.status === 409;
      await assert.rejects(report(bound), conflict);
      await assert.rejects(verify(pending), conflict);
      eq(await read((st) => st.issues[bound].outcome), "unknown");
      await configure("shadow", true);
      eq((await lookup("usable")).taskFit, "ok");
      eq((await report(bound)).contractCheck.status, "conflict");
      await verify(pending);
      await boards(1);
      await configure("strict", true);
      // 同一任务还复用了其他有效卡时，只展示仍合格的卡。
      const other = await take(s.seedData.claim);
      await report(other);
      await verify(other);
      await boards(1);
      const mixed = await a("lead", "community_map", { catalog: "reuse" });
      eq(mixed.catalog.reuse[0].claim, s.seedData.claim);
      await a("ops", "report_outcome", {
        id: bound,
        task: t,
        outcome: "failed",
        reason,
      });
      ok(
        await read((st) => values(st.feedback).some((x) => x.issue === bound)),
      );
    },
  );

  await check(
    "ISSUE-85",
    "取用凭证独立保存请求口径，按现行策略复核",
    async () => {
      const configure = (contractMode: string, deprecated: boolean) =>
        a("lead", "configure_metric", {
          ...catalogArgs,
          deprecated,
          contractMode,
        });
      await configure("strict", false);
      const base = { task: task("ops"), id: s.seedData.claim };
      const checkout = (args: Obj) =>
        a("ops", "checkout_knowledge", { ...base, ...args });
      const request = "metric-replay-85";
      const take = { request, metricContract: validContract };
      const issued = await checkout(take);
      eq(issued.can_cite, true);
      eq(issued.contractCheck.status, "consistent");
      const ref = { task: base.task, id: issued.issue_id };
      const page = () =>
        a("ops", "inspect_knowledge", { ...base, issue: ref.id });
      const revalidate = () => a("ops", "revalidate", ref);
      const row = () => read((st) => st.issues[ref.id]);
      assert.deepEqual((await row()).requestContract, validContract);
      eq(await read((st) => st.claims[base.id].metricContract), undefined);
      eq((await page()).content.contractCheck.status, "consistent");
      eq(
        (
          await checkout({
            request,
            metricContract: {
              ...validContract,
              window: { observedDays: 7, mature: true },
            },
          })
        ).issue_id,
        ref.id,
      );
      eq(
        await read(
          (st) =>
            values(st.issues).filter((r) => r.key === st.issues[ref.id].key)
              .length,
        ),
        1,
      );
      await assert.rejects(checkout({ request }), { status: 409 });
      await assert.rejects(
        checkout({
          request,
          metricContract: {
            ...validContract,
            inputs: [...validContract.inputs].reverse(),
          },
        }),
        { status: 409 },
      );
      const legacy = { request: "metric-legacy-85" };
      const old = await checkout(legacy);
      eq((await checkout(legacy)).issue_id, old.issue_id);
      await assert.rejects(
        checkout({ ...legacy, metricContract: validContract }),
        { status: 409 },
      );
      await configure("strict", true);
      const fresh = await checkout({ metricContract: validContract });
      eq(fresh.can_cite, false);
      eq(fresh.contractCheck.status, "conflict");
      const before = await row();
      const rv = await revalidate();
      eq(rv.can_cite, false);
      assert.deepEqual(rv.contractCheck, fresh.contractCheck);
      const blocked = await page();
      eq(blocked.can_cite, false);
      eq(blocked.content, undefined);
      ok(
        blocked.issueError.includes(
          rv.contractCheck.issues.find(
            (i: Obj) => i.code === "deprecated_version",
          ).message,
        ),
      );
      eq(
        (await a("ops", "revalidate", { ...ref, id: old.issue_id }))
          .contractCheck,
        undefined,
      );
      eq(
        (await a("ops", "inspect_knowledge", { ...base, issue: old.issue_id }))
          .content.contractCheck,
        undefined,
      );
      const artifact = { ...ref, artifact: "report-85", version: "v1" };
      const conflict = { status: 409, code: "contract_conflict" };
      await assert.rejects(a("ops", "cite", ref), conflict);
      assert.deepEqual(await row(), before);
      await assert.rejects(a("ops", "bind_artifact", artifact), conflict);
      assert.deepEqual(await row(), before);
      await configure("shadow", true);
      const warnings = () =>
        read(
          (st) =>
            values(st.audit).filter((r) => r.op === "shadow_check").length,
        );
      const count = await warnings();
      eq((await revalidate()).contractCheck.status, "conflict");
      eq((await page()).content.contractCheck.status, "conflict");
      eq(await warnings(), count);
      eq((await a("ops", "cite", ref)).contractCheck.status, "conflict");
      eq(
        (await a("ops", "bind_artifact", artifact)).contractCheck.status,
        "conflict",
      );
      eq(await warnings(), count + 2);
    },
  );

  await check(
    "OPT-016",
    "原件充分时 review_fit 返回 inspect 且不额外求助",
    async () => {
      const p = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "苹果充值对账按北京时间（UTC+8）自然日切天，且按 order_id 去重。",
      });
      await a("lead", "review", {
        id: p.id,
        decision: "approve",
        reason,
        neutralTitle: "苹果充值对账口径",
        scenario: "充值对账",
      });
      const fit = await a("ops", "review_fit", {
        task: task("ops"),
        id: p.id,
        query: "苹果充值对账按什么结算时区以及订单去重键是什么？",
      });
      eq(fit.fit, "inspect");
      eq(fit.answerability, "inspect");
      eq(fit.missing.length, 0);
      ok(fit.covered.includes("时区") && fit.covered.includes("去重键"));
    },
  );

  await check(
    "OPT-017",
    "已知结算时区但缺订单去重键，review_fit 返回 partial 分离已覆盖与缺失项",
    async () => {
      const p = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "苹果充值对账按北京时间（UTC+8）自然日切天结算。",
      });
      await a("lead", "review", {
        id: p.id,
        decision: "approve",
        reason,
        neutralTitle: "苹果充值结算时区",
        scenario: "充值对账",
      });
      const fit = await a("ops", "review_fit", {
        task: task("ops"),
        id: p.id,
        query: "苹果充值对账按什么结算时区以及订单去重键是什么？",
      });
      eq(fit.fit, "gap");
      eq(fit.answerability, "partial");
      ok(fit.covered.includes("时区"));
      assert.deepEqual(fit.missing, ["去重键"]);
    },
  );

  await check(
    "OPT-018",
    "跨任务相似缺口提示不跨范围泄露，且区分大小写业务键 SKU-A 与 sku-a",
    async () => {
      const n1 = await a("ops", "register_need", {
        task: task("ops"),
        brief: "苹果充值对账 SKU-A 订单去重键确认",
        decision: "决定对账报表口径",
        missing: "缺少 SKU-A 原始订单去重键定义",
        conditions: ["确认 SKU-A 去重键字段"],
        subject: "数据分析",
        kind: "single",
        visibility: "targeted",
        necessary: true,
      });
      // 私有需求不可泄露给其他同事
      await a("ops", "register_need", {
        task: task("ops"),
        brief: "苹果充值对账私有备注确认",
        decision: "内部草稿判断",
        missing: "仅本人查看的私有缺口",
        conditions: ["内部确认"],
        subject: "数据分析",
        kind: "single",
        visibility: "private",
        necessary: false,
      });
      // 事前预检 checkOnly=true：命中相似需求但不落库建单、不扣额度
      const preview = await a("qa", "register_need", {
        task: task("qa"),
        brief: "核实苹果充值对账 SKU-A 去重键",
        decision: "核对充值订单总数",
        missing: "确认 SKU-A 去重键原始字段",
        conditions: ["提供原始去重键定义"],
        subject: "数据分析",
        kind: "single",
        visibility: "targeted",
        necessary: true,
        checkOnly: true,
      });
      eq(preview.state, "preview");
      eq(preview.applied, false);
      eq(preview.id, null);
      ok(preview.similarNeeds?.some((x: Obj) => x.id === n1.id));
      ok(!preview.similarNeeds?.some((x: Obj) => x.brief.includes("私有")));
      eq(await read((st) => values(st.needs).length), 2);

      // 同产品同版本同 SKU-A -> 正式登记仍返回 similarNeeds 建议补证
      const n2 = await a("qa", "register_need", {
        task: task("qa"),
        brief: "核实苹果充值对账 SKU-A 去重键",
        decision: "核对充值订单总数",
        missing: "确认 SKU-A 去重键原始字段",
        conditions: ["提供原始去重键定义"],
        subject: "数据分析",
        kind: "single",
        visibility: "targeted",
        necessary: true,
      });
      ok(n2.similarNeeds?.some((x: Obj) => x.id === n1.id));
      ok(!n2.similarNeeds?.some((x: Obj) => x.brief.includes("私有")));

      // 仅大小写不同的 sku-a -> 禁止折叠误并
      const n3 = await a("analyst", "register_need", {
        task: task("analyst"),
        brief: "核实苹果充值对账 sku-a 去重键",
        decision: "核对另一业务对象 sku-a",
        missing: "确认 sku-a 去重键原始字段",
        conditions: ["提供 sku-a 去重键定义"],
        subject: "数据分析",
        kind: "single",
        visibility: "targeted",
        necessary: true,
      });
      ok(!n3.similarNeeds?.some((x: Obj) => x.id === n1.id));
    },
  );

  await check(
    "OPT-019",
    "发现已引用知识错误走反例纠错链并保留追溯",
    async () => {
      const co = await a("ops", "checkout_knowledge", {
        task: task("ops"),
        id: s.seedData.claim,
      });
      ok(co.can_cite);
      await a("ops", "cite", { task: task("ops"), id: co.issue_id });
      const fb = await a("ops", "report_outcome", {
        task: task("ops"),
        id: co.issue_id,
        outcome: "counter",
        reason: "复核发现该结论与当前实测结果矛盾",
      });
      eq(fb.disputed, true);
    },
  );

  await check(
    "OPT-020",
    "绕过笔谈直调 HTTP 保持鉴权、契约与流控生效，且新字段备份恢复完整一致",
    async () => {
      await a("lead", "configure_metric", {
        ...catalogArgs,
        contractMode: "shadow",
      });
      const grant = (
        await a("dev", "delegate", {
          task: task("dev"),
          agent: "raw-http-client",
          abilities: ["evidence", "propose", "request_status"],
          expires: Date.now() + 600000,
        })
      ).token;
      const rawBody = "HTTP 直调原始摘录\r\n新客🌟留存";
      const r = utf16ToUtf8Range(
        rawBody,
        rawBody.indexOf("留"),
        rawBody.indexOf("留") + 1,
      )!;
      const evResp = await s.http(grant, "evidence", {
        task: task("dev"),
        source: "HTTP-01",
        revision: "1",
        run: "http-run",
        locator: "第二行",
        body: "HTTP 直调原始摘录 新客留存",
        rawBody,
        vouchers: [
          {
            tier: "excerpt_anchor",
            unit: "utf8_bytes",
            start: r.start,
            end: r.end,
            quote: "留",
            snapshotHash: sha256Bytes(rawBody),
          },
        ],
        request: "http-ev-1",
      });
      eq(evResp.status, 200);
      eq(evResp.body.voucherStatus, "verified");
      const pResp = await s.http(grant, "propose", {
        ...common,
        refs: [evResp.body.id],
        body: "按新客留存契约记录 HTTP 直调主张。",
        metricContract: { ...validContract, unit: "percent" },
        request: "http-prop-1",
      });
      eq(pResp.status, 200);
      eq(pResp.body.contractCheck.status, "conflict");
      // 越权调用未授权动作被拒
      const denied = await s.http(grant, "configure_metric", catalogArgs);
      eq(denied.status, 403);

      // P0 持久化与备份恢复门槛：验证 metrics 目录、rawBody、vouchers、metricContract 完整还原
      const snap = await db.backup();
      const extra = await a("dev", "propose", {
        ...common,
        refs: [evResp.body.id],
        body: "快照之后的增量契约主张。",
        metricContract: validContract,
      });
      const tail = await db.tail(snap.seq);
      const restored = new Store(
        await s.pg.database("wb_p0_restore_" + Date.now()),
        db.tenant,
      );
      try {
        await restored.migrate();
        await restored.restore(snap, tail, tail.high);
        const verified = await restored.tx(
          "check",
          (st) => ({
            metric: st.policies.A.metrics?.["demo.d1@v1"]?.formula,
            rawPreserved: st.evidence[evResp.body.id]?.rawBody === rawBody,
            voucherOk:
              st.evidence[evResp.body.id]?.voucherStatus === "verified",
            contractStatus: st.claims[extra.id]?.contractCheck?.status,
          }),
          true,
        );
        assert.deepEqual(verified, {
          metric: "back / total",
          rawPreserved: true,
          voucherOk: true,
          contractStatus: "consistent",
        });
      } finally {
        await restored.close();
      }
    },
  );
} finally {
  mkdirSync(".artifacts", { recursive: true });
  writeFileSync(".artifacts/p0-batch1.json", JSON.stringify(results, null, 2));
  await s.stop();
}
const failed = results.filter((x) => !x.passed).map((x) => x.id);
console.log("p0-batch1 checked", results.length, "failed", failed);
assert.equal(failed.length, 0);
