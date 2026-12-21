import { z } from "zod";
export const defaults = {
  burst: 3,
  daily: 20,
  totalBurst: 30,
  totalDaily: 200,
  candidates: 2,
  questions: 5,
  recipient: 6,
  urgentBurst: 4,
  urgentDaily: 15,
  backlog: 30,
  queuedMinutes: 450,
  messages: 30,
  reach: 12,
  depth: 4,
  cooldown: 10,
  throttleAt: 3,
  reviewAt: 6,
  isolateAt: 10,
  disableAt: 16,
};
export type Limits = typeof defaults;
export const captions: Record<keyof Limits, string> = {
  burst: "自动 / 10 分钟",
  daily: "自动 / 天",
  totalBurst: "员工合计 / 10 分钟",
  totalDaily: "员工合计 / 天",
  candidates: "自动候选 / 天",
  questions: "自动求助 / 天",
  recipient: "每人普通提醒 / 天",
  urgentBurst: "紧急上报 / 10 分钟",
  urgentDaily: "紧急上报 / 天",
  backlog: "积压件数",
  queuedMinutes: "积压分钟",
  messages: "每链消息",
  reach: "每链触达人数",
  depth: "每链深度",
  cooldown: "冷却分钟",
  throttleAt: "限流次数",
  reviewAt: "转审次数",
  isolateAt: "隔离次数",
  disableAt: "停用次数",
};
export const levelNames = {
  normal: "正常",
  throttle: "短时限流",
  review: "转人工复核",
  quarantine: "隔离",
  disabled: "停用传播",
};
const reason = z.string().trim().min(2).max(240);
export const trafficShapes = (key: z.ZodType) => ({
  traffic_status: {},
  traffic_policy: {
    limits: z
      .strictObject(
        Object.fromEntries(
          Object.keys(defaults).map((k) => [
            k,
            z.number().int().min(1).max(10000),
          ]),
        ),
      )
      .partial()
      .refine((x) => Object.keys(x).length > 0),
    reason,
  },
  traffic_appeal: { reason },
  traffic_decide: {
    employee: key,
    level: z.enum(["normal", "throttle", "review", "quarantine", "disabled"]),
    reason,
  },
});
