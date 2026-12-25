import type {
  Candidate,
  CommonsCardItem,
  CommonsSearchItem,
} from "../../packages/contracts/responses.ts";

export function mapCommonsToCandidates(
  rows: (CommonsCardItem | CommonsSearchItem)[],
): Candidate[] {
  return rows.map((r) => {
    const direct = Boolean(r.body);
    return {
      id: r.id,
      product: r.product,
      release: r.release,
      kind: "kind" in r && r.kind ? String(r.kind) : "method",
      subject: direct ? String(r.body) : r.title || r.subtopic || r.product,
      scenario: "scenario" in r ? r.scenario : undefined,
      spaceKind: "commons",
      subtopic: r.subtopic,
      series: r.series,
      version: "version" in r ? r.version : undefined,
      stack: "stack" in r ? r.stack : undefined,
      depts: [],
      functions: [],
      reason: direct ? "公共经验直读" : "中性题面 · 正文需核验",
      state: r.shareTier === "shared" ? "shared" : "active",
      usable: true,
      shareTier: r.shareTier,
      directRead: direct,
      body: r.body,
      limits: r.limits,
      verify: r.verify,
      hasDispute: r.hasDispute,
      hasCounter: "hasCounter" in r ? Boolean(r.hasCounter) : undefined,
    };
  });
}

export function errorHint(text: string): string {
  if (/请登录|权限|授权|令牌|403|401|重新登录|登录已失效|超出委托/.test(text))
    return "属于权限或登录问题，不是网络故障：请到「连接 AI 客户端」核对授权范围或重新登录后再试。";
  if (/资料不可用/.test(text))
    return "当前账号无法查看这条记录，或记录已更新。请刷新列表，或切换到有权限的任务后再试。";
  if (/任务已结束|已取消/.test(text))
    return "当前记录或任务状态不支持此操作（可能已结束或已取消）：建议刷新列表或切换为进行中的任务后再试。";
  if (/不存在|已撤回|已失效|404|已归档|没有可查看/.test(text))
    return "相关记录可能已更新、撤回或归档：建议刷新列表确认最新状态，避免按旧链接重复操作。";
  return "若刚提交过写入，请先刷新任务或列表确认是否已生效再决定重试，避免换请求号重复提交；网络与查询类操作可稍后重试。";
}
