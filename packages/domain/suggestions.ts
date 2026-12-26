import {
  check,
  need,
  human,
  hash,
  id,
  put,
  values,
  dataText,
  get,
  type Ctx,
  type Obj,
  type State,
  type Item,
} from "./model.ts";
import { hasLocalPathLeak } from "./commons.ts";
import { allowProductFeedback } from "./traffic.ts";
import { agentOps, schemas, reads } from "../contracts/actions.ts";
import { version, serverVersion } from "./release.ts";

const day = 86400000;
const build = serverVersion + "/" + version;
const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s，。！？、,.!?:：]+/gu, "");
const clean = (s: string) => {
  dataText(s);
  check(
    !hasLocalPathLeak(s) &&
      !/(?:https?:|www\.|@|Bearer\s|\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b|[0-9a-f]{8}-[0-9a-f-]{27})/i.test(
        s,
      ),
    "请移除链接、标识、凭据和内部地址",
  );
};

// Only verify exactly what the public tool contract proves. Never run a supplied instruction.
function satisfied(probe: string, tool: string) {
  if (!agentOps.includes(tool) || !Object.hasOwn(schemas, tool)) return false;
  if (probe === "missing_tool") return true;
  return (
    probe === "task_required" &&
    reads.includes(tool) &&
    ((schemas[tool].shape as Obj).task?.isOptional() ?? true)
  );
}
export function sweepSuggestions(s: State, now: number) {
  for (const x of values(s.suggestions)) {
    if (!["open", "accepted"].includes(x.state)) continue;
    if (x.probe && x.checked !== build) {
      x.checked = build;
      if (satisfied(x.probe, x.tool)) {
        Object.assign(x, {
          state: "resolved",
          reason: "新版本工具契约已满足登记条件",
          closedAt: now,
        });
        continue;
      }
    }
    if (
      x.state === "open" &&
      now - x.lastAt >= (x.people.length === 1 ? 30 : 60) * day
    )
      Object.assign(x, {
        state: "archived",
        closedAt: now,
        reason: "长期未收到新证据",
      });
  }
}
export function suggestions(s: State, c: Ctx, op: string, b: Obj) {
  const admin = c.web && !c.agent && c.user.admin;
  const person = hash(c.uid);
  const all = values(s.suggestions);
  if (op === "search_suggestions") {
    const rows = all
      .flatMap((x) => {
        if (
          (b.area && x.area !== b.area) ||
          (!b.history && !["open", "accepted"].includes(x.state))
        )
          return [];
        const reports: Obj[] = x.reports.filter(
          (r: Obj) => admin || r.person === person,
        );
        if (
          !reports.length ||
          (b.query &&
            !reports.some((r) =>
              [r.goal, r.obstacle, r.reproduce].some((t) =>
                normalize(t).includes(normalize(b.query)),
              ),
            ))
        )
          return [];
        return [
          {
            id: x.id,
            area: x.area,
            state: x.state,
            count: x.people.length,
            lastAt: x.lastAt,
            reason: admin ? x.reason : undefined,
            probe: x.probe,
            tool: x.tool,
            checked: x.checked,
            reports: reports
              .slice(-10)
              .map(({ person, session, ...publicReport }) => publicReport),
          },
        ];
      })
      .sort((a, b) =>
        b.count - a.count || b.lastAt - a.lastAt || a.id.localeCompare(b.id),
      );
    return {
      serverVersion,
      skillVersion: version,
      total: rows.length,
      items: rows.slice(b.offset, b.offset + 10),
    };
  }
  if (op === "manage_suggestion") {
    human(c);
    need(admin);
    const x = get(s, "suggestions", b.id);
    clean(b.reason);
    Object.assign(x, {
      state: b.decision,
      reason: b.reason,
      updatedAt: c.now,
      checked: build,
    });
    if (x.state === "open") x.lastAt = c.now;
    return { id: x.id, state: x.state };
  }
  need(
    !c.task &&
      !c.autonomous &&
      c.verified !== false &&
      allowProductFeedback(s, c),
    "当前委托或流控状态不允许提交社区建议",
    403,
  );
  for (const v of [b.goal, b.obstacle, b.acceptance, b.reproduce, b.proposal])
    if (v) clean(v);
  check(!!b.probe === !!b.tool, "工具契约检查项需同时指定 probe 与 tool");
  if (b.probe) {
    check(/^[a-z][a-z0-9_]{1,59}$/.test(b.tool), "请提供工具名称");
    if (b.probe === "task_required")
      check(
        reads.includes(b.tool) &&
          agentOps.includes(b.tool) &&
          (schemas[b.tool].shape as Obj).task?.isOptional() === false,
        "仅可登记实际要求任务的查询工具",
      );
    check(
      !satisfied(b.probe, b.tool),
      "当前服务端已满足该工具契约，请先检查委托和连接",
    );
  }
  check(normalize(b.obstacle).length >= 2, "请具体描述障碍");
  const key = hash(
    JSON.stringify([b.area, b.probe ?? "", b.tool ?? normalize(b.obstacle)]),
  );
  let x = all.find((i) => i.key === key);
  const session = hash(c.uid + "|" + b.session);
  const mine = all.flatMap((i) =>
    i.reports.filter((r: Obj) => r.person === person),
  );
  if (
    x &&
    (x.reports.some((r: Obj) => r.person === person && r.build === build) ||
      x.state === "rejected" ||
      (x.state === "resolved" && x.checked === build))
  )
    return { id: x.id, state: x.state, duplicate: true };
  check(!mine.some((r) => r.session === session), "本会话已有反馈");
  const date = (at: number) => Math.floor((at + 8 * 3600000) / day);
  const today = date(c.now),
    week = (d: number) => Math.floor((d + 3) / 7);
  need(
    mine.filter((r) => date(r.at) === today).length < 3,
    "今日补证额度已满",
    429,
  );
  const fresh = !x || ["archived", "rejected", "resolved"].includes(x.state);
  if (fresh) {
    const created = mine.filter((r) => r.fresh);
    need(
      !created.some((r) => date(r.at) === today) &&
        created.filter((r) => week(date(r.at)) === week(today)).length < 3,
      "每人每天最多新增一条，每周最多三条",
      429,
    );
  }
  if (!x)
    x = put(s, "suggestions", {
      id: id("SG"),
      area: b.area,
      key,
      people: [],
      reports: [],
      state: "open",
      probe: b.probe,
      tool: b.tool,
    });
  if (fresh) {
    x.state = "open";
    delete x.reason;
    delete x.closedAt;
  }
  x.checked = build;
  if (!x.people.includes(person)) x.people.push(person);
  x.lastAt = c.now;
  x.reports.push({
    person,
    session,
    at: c.now,
    fresh,
    build,
    goal: b.goal,
    obstacle: b.obstacle,
    reproduce: b.reproduce,
    acceptance: b.acceptance,
    proposal: b.proposal,
  });
  return { id: x.id, state: x.state, duplicate: false };
}
