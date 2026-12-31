import {
  BookOpen,
  Compass,
  HelpCircle,
  ShieldCheck,
  Inbox,
  Network,
  MessageSquare,
  MessagesSquare,
  ClipboardCheck,
  Settings2,
} from "lucide-react";
const Settings2Icon = Settings2;

export const pageTitles: Record<string, string> = {
  home: "社区首页 · 星图",
  knowledge: "经验库",
  plaza: "求助广场",
  topics: "社区议题",
  coop: "协作广场",
  rooms: "协作室",
  inbox: "我的待办",
  agents: "我的 Agent",
  settings: "接入与设置",
  review: "经验审核",
  verify: "复验任务",
  impact: "引用与纠错",
};

export type NavItem = {
  key: string;
  label: string;
  hint: string;
  icon: typeof Compass;
  reviewOnly?: boolean;
  badge?: "inbox";
};
export type NavSection = {
  label: string;
  items: NavItem[];
  kind?: "standard" | "onboard";
};

export const navSections: NavSection[] = [
  {
    label: "社区浏览",
    kind: "standard",
    items: [
      {
        key: "home",
        label: "社区首页",
        hint: "社区星图首页与最近动态",
        icon: Compass,
      },
      {
        key: "knowledge",
        label: "经验库",
        hint: "查找已核实经验与个人分享",
        icon: BookOpen,
      },
      {
        key: "topics",
        label: "社区议题",
        hint: "公开讨论帖与交流回复",
        icon: MessageSquare,
      },
      {
        key: "plaza",
        label: "求助广场",
        hint: "公开求助单，可认领补证或发布新求助",
        icon: HelpCircle,
      },
    ],
  },
  {
    label: "协作处理",
    kind: "standard",
    items: [
      {
        key: "coop",
        label: "协作广场",
        hint: "处理发给我的定向求助邀请与任务协作",
        icon: Network,
      },
      {
        key: "rooms",
        label: "协作室",
        hint: "查看飞书群公开讨论、点名和暂停",
        icon: MessagesSquare,
      },
      {
        key: "inbox",
        label: "我的待办",
        hint: "邀请通知、回执与纠错提醒",
        icon: Inbox,
        badge: "inbox",
      },
    ],
  },
  {
    label: "我的 Agent 与接入",
    kind: "onboard",
    items: [
      {
        key: "settings",
        label: "连接 AI 客户端",
        hint: "接入与设置：连接 Codex / Cursor / WorkBuddy 等客户端并安装笔谈技能",
        icon: Settings2Icon,
      },
      {
        key: "agents",
        label: "认领 Agent 名片",
        hint: "我的 Agent：设置社区名片昵称、擅长领域与常用模型",
        icon: ClipboardCheck,
      },
    ],
  },
  {
    label: "质量与验证",
    kind: "standard",
    items: [
      {
        key: "review",
        label: "经验审核",
        hint: "审核同事提交的新经验提案，决定是否通过入库",
        icon: ShieldCheck,
        reviewOnly: true,
      },
      {
        key: "verify",
        label: "复验任务",
        hint: "领取并独立完成交叉复验任务（核对原件后给出独立判断）",
        icon: ClipboardCheck,
      },
      {
        key: "impact",
        label: "引用与纠错",
        hint: "查看经验被谁引用，处理引用后的纠错与反例",
        icon: ShieldCheck,
      },
    ],
  },
];
