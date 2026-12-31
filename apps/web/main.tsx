import {
  templates,
  templateOf,
  templateIds,
  needsResult,
  type Template,
} from "../../packages/contracts/commons-templates.ts";
import { spaceName, topicName, sourceName } from "./presentation.tsx";
import { cardIssues } from "../../packages/contracts/card.ts";
import React, { useState, useEffect, useRef, lazy, Suspense } from "react";
import { pageTitles, navSections } from "./navConfig.ts";
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import { mapCommonsToCandidates, errorHint } from "./mapCandidates.ts";
import { loadOpenRelated } from "./similarOpen.ts";
import { renderInboxItem } from "./inboxItem.tsx";
import { createRoot } from "react-dom/client";
import {
  BookOpen,
  Bot,
  Compass,
  HelpCircle,
  ShieldCheck,
  Plus,
  Search,
  Menu,
  X,
  ChevronRight,
  LogOut,
  Filter,
  Inbox,
  RefreshCw,
  Network,
  Moon,
  Sun,
  MessageSquare,
  Settings2,
} from "lucide-react";
import {
  Brand,
  Modal,
  type Data,
  type Spec,
  type Field,
  type PrecheckItem,
  f,
  memo,
  pick,
  yes,
  multi,
  adv,
} from "./forms.tsx";
import "./style.css";
import {
  client,
  configureWebCsrf,
  go,
  hashReturnPath,
  isUnprovisionedAuthError,
  knowledgeHash,
  loginEntryUrl,
  loginReturnPath,
  newId,
  route,
  navigate,
  navigateKnowledge,
  safeReturnPath,
  type ClaimRef,
  type Payload,
  type Filters,
  type Result,
  type Session,
} from "./client.ts";
import {
  avatarTone,
  date,
  label,
  PageStarts,
  split,
  State,
} from "./shared.tsx";
import { Details, type Detail } from "./Details.tsx";
import type {
  Topic,
  Thread,
  Notice,
  Home,
  Checkout,
  Candidate,
  Impact,
  ReviewQueue,
  ReviewItem,
  Draft,
  KnowledgePageView,
  AgentCard,
  CommunityMapView,
  HelpPlazaView,
  CommonsCardItem,
  CommonsSearchItem,
  CommonsDeepItem,
} from "../../packages/contracts/responses.ts";
import { HomePage } from "./HomePage.tsx";
import { KnowledgePage } from "./KnowledgePage.tsx";
import { TopicsPage } from "./TopicsPage.tsx";
import { InboxPage } from "./InboxPage.tsx";
import type { ReviewData } from "./VerificationPage.tsx";
import type { Responses } from "../../packages/contracts/responses.ts";
const AgentsPage = lazy(() =>
  import("./AgentsPage.tsx").then((m) => ({ default: m.AgentsPage })),
);
const HelpPlazaPage = lazy(() =>
  import("./HelpPlazaPage.tsx").then((m) => ({ default: m.HelpPlazaPage })),
);
const ReviewPage = lazy(() =>
  import("./ReviewPage.tsx").then((m) => ({ default: m.ReviewPage })),
);
const ImpactPage = lazy(() =>
  import("./ImpactPage.tsx").then((m) => ({ default: m.ImpactPage })),
);
const SettingsPage = lazy(() =>
  import("./SettingsPage.tsx").then((m) => ({ default: m.SettingsPage })),
);
const VerificationPage = lazy(() =>
  import("./VerificationPage.tsx").then((m) => ({
    default: m.VerificationPage,
  })),
);
const RoomsPage = lazy(() => import("./RoomsPage.tsx"));
const CooperationPage = lazy(() =>
  import("./CooperationPage.tsx").then((m) => ({ default: m.CooperationPage })),
);
const AuthorizePage = lazy(() =>
  import("./AuthorizePage.tsx").then((m) => ({ default: m.AuthorizePage })),
);
type Cooperation = {
  board: Responses["work_board"];
  offers: Responses["open_needs"];
  analytics?: Responses["collaboration_metrics"];
};
type ToastTone = "info" | "ok" | "warn" | "err";
type ToastItem = { id: string; text: string; tone: ToastTone };
export type ScopedApi = (
  op: string,
  body?: Payload,
  options?: { request?: string },
) => Promise<any>;
type WriteStep = {
  op: string;
  payload?: Payload;
  request: string;
  attempted: boolean;
};
type WriteAction = {
  steps: WriteStep[];
  run: () => Promise<unknown>;
};

function ambiguousFailure(error: unknown): boolean {
  return Boolean((error as { ambiguous?: boolean })?.ambiguous);
}

type KnowledgeTopic = Pick<Topic, "id" | "title" | "product" | "release">;
type KnowledgeScope = {
  task: string;
  source: "task" | "commons" | "favorites";
  topic?: string;
  query: string;
  filters: Filters;
};
// 定向/非公开议题关联只在本标签页按原账号恢复，绝不写入可复制的链接。
const LOCAL_TOPIC_KEY = "wb-knowledge-local-topic";
type LocalKnowledgeTopic = KnowledgeTopic & { uid: string };
function saveLocalTopic(value: LocalKnowledgeTopic | null) {
  try {
    if (value) sessionStorage.setItem(LOCAL_TOPIC_KEY, JSON.stringify(value));
    else sessionStorage.removeItem(LOCAL_TOPIC_KEY);
  } catch {}
}
function readLocalTopic(uid: string): KnowledgeTopic | undefined {
  if (!uid) return undefined;
  try {
    const raw = sessionStorage.getItem(LOCAL_TOPIC_KEY);
    if (!raw) return undefined;
    const saved = JSON.parse(raw) as Partial<LocalKnowledgeTopic>;
    if (
      saved?.uid !== uid ||
      typeof saved.id !== "string" ||
      typeof saved.title !== "string" ||
      typeof saved.product !== "string" ||
      typeof saved.release !== "string"
    )
      return undefined;
    return {
      id: saved.id,
      title: saved.title,
      product: saved.product,
      release: saved.release,
    };
  } catch {
    return undefined;
  }
}

function commonsParams(scope: KnowledgeScope, home: Home) {
  const product = scope.filters.products?.find((id) =>
    home.spaces?.some(
      (sp) =>
        sp.id === id &&
        sp.spaceKind === "commons" &&
        sp.openToAll !== false &&
        !sp.archived,
    ),
  );
  return {
    mode: "browse",
    view: "card",
    limit: scope.topic ? 30 : 20,
    ...(scope.topic
      ? { topic: scope.topic }
      : { query: scope.query || undefined }),
    ...(product ? { product } : {}),
    subtopic: scope.filters.subtopic?.[0],
  };
}

function commonsRows(
  rows: (CommonsCardItem | CommonsSearchItem | CommonsDeepItem)[],
  previous: Candidate[] = [],
) {
  const seen = new Set(previous.map((x) => x.id));
  const merged = [...previous];
  for (const row of mapCommonsToCandidates(
    rows.filter((row) => "release" in row),
  )) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  return merged;
}

type TopicSort = "recent" | "title";
function useDesk() {
  const [session, setSession] = useState<Session>({ demo: false }),
    [home, setHome] = useState<Home>(),
    [page, setPage] = useState("home"),
    [task, setTask] = useState(""),
    [taskQuery, setTaskQuery] = useState(""),
    [modal, dialog] = useState<Spec>(),
    [toasts, setToasts] = useState<ToastItem[]>([]),
    [error, fail] = useState(""),
    [errorStatus, setErrorStatus] = useState<number | undefined>(undefined),
    [theme, setTheme] = useState<"light" | "dark">(() => {
      try {
        const saved = localStorage.getItem("wb-theme");
        if (saved === "dark" || saved === "light") return saved;
        return window.matchMedia?.("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light";
      } catch {
        return "light";
      }
    });
  const topicStarts = useRef(new PageStarts());
  const topicQuery = useRef("");
  const webOnly = session.webOnly === true;
  const toastSeq = useRef(0);
  const toast = (text: string, tone: ToastTone = "info") => {
    if (!text) {
      setToasts([]);
      return;
    }
    toastSeq.current += 1;
    const tid = newId();
    setToasts([{ id: tid, text, tone }]);
    setTimeout(
      () => setToasts((prev) => prev.filter((x) => x.id !== tid)),
      4500,
    );
  };
  const dismissToast = (tid: string) =>
    setToasts((prev) => prev.filter((x) => x.id !== tid));
  const toggleTheme = () =>
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      try {
        localStorage.setItem("wb-theme", next);
      } catch {}
      return next;
    });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    try {
      localStorage.removeItem("wb-ui-mode");
    } catch {}
  }, []);
  const msg = toasts[toasts.length - 1]?.text || "";
  const [q, setQ] = useState(""),
    [found, results] = useState<Candidate[]>([]),
    [searchHint, setSearchHint] = useState(""),
    [topic, setTopic] = useState<Thread>(),
    [checkout, setCheckout] = useState<Checkout>(),
    [claimRef, setClaimRef] = useState<ClaimRef>(),
    [pageView, setPageView] = useState<KnowledgePageView>(),
    [rows, setRows] = useState<Topic[]>([]),
    [review, setReview] = useState<ReviewQueue>(),
    [reviewData, setReviewData] = useState<ReviewData>(),
    [collab, setCollab] = useState<Cooperation>(),
    [impact, setImpact] = useState<Impact>(),
    [map, setMap] = useState<CommunityMapView>(),
    [mapDim, updateMapDim] = useState<"product" | "dept" | "function">(
      "product",
    ),
    [agents, setAgents] = useState<AgentCard[]>(),
    [plaza, setPlaza] = useState<HelpPlazaView>(),
    [view, setView] = useState<Detail>(),
    [topicTotal, setTopicTotal] = useState(0),
    [topicPage, setTopicPage] = useState(1),
    [topicNextCursor, setTopicNextCursor] = useState<string | null>(),
    [topicSort, setTopicSort] = useState<TopicSort>("recent"),
    [coopFocusNeed, setCoopFocusNeed] = useState(""),
    [drawer, show] = useState(false),
    [filters, filter] = useState<Filters>({}),
    [knowledgeSource, setKnowledgeSourceState] = useState<
      "task" | "commons" | "favorites"
    >("task"),
    [commonsNextCursor, setCommonsNextCursor] = useState<string | null>(null),
    [panel, updatePanel] = useState("pending"),
    [pageFocus, setPageFocus] = useState(""),
    [pageTab, setPageTab] = useState(""),
    [oauthReq, setOauthReq] = useState<string>();
  const currentTask = useRef("");
  currentTask.current = task;
  const knowledgeSourceRef = useRef<"task" | "commons" | "favorites">("task");
  const knowledgeTopicRef = useRef<KnowledgeTopic | null>(null);
  const [knowledgeTopic, setKnowledgeTopic] = useState<KnowledgeTopic | null>(
    null,
  );
  // 议题是否可写进链接（公开讨论可分享；定向议题只留本地标记）。
  const knowledgeTopicShareableRef = useRef(true);
  // 路由/历史要求恢复的议题定位：#95 的议题筛选与 #96 的列表路由共用这一份状态。
  const knowledgeTopicRequestRef = useRef<
    { kind: "public"; id: string } | { kind: "local" } | null
  >(null);
  // 路由固定的任务：仅在当前账号可见任务里命中才取数，否则提示重新选择而不换默认任务。
  const knowledgeTaskPinRef = useRef("");
  const [knowledgeNotice, setKnowledgeNotice] = useState("");
  // 每次提交都分配新的对象，即使查询条件相同也能区分两次请求。
  const activeSearch = useRef<KnowledgeScope | undefined>(undefined);
  const [scope, setScope] = useState<KnowledgeScope>();
  const [searchError, setSearchError] = useState("");
  // 知识列表请求本身失败或被截断时，空态不能当作知识缺口来引导求助。
  const [searchFailed, setSearchFailed] = useState(false);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [paging, setPaging] = useState(false);
  const commonsCursorRef = useRef<string | null>(null);
  const currentSearch = () =>
    !!scope && activeSearch.current === scope && scope.task === task;
  const committedQuery = scope?.query ?? q;
  const [recheck, setRecheck] = useState<
    "idle" | "checking" | "failed" | "invalid"
  >("idle");
  const checking = recheck !== "idle";
  const [loading, wait] = useState(false);
  const seq = useRef(0),
    lastAction = useRef<(() => Promise<unknown>) | undefined>(undefined),
    lastWrite = useRef<WriteAction | undefined>(undefined),
    [retryMode, setRetryMode] = useState<"retry" | "reconcile">("retry");
  const { read, api: rawApi } = client(session.identity?.csrf || "");
  const checkStep = async (step: WriteStep): Promise<boolean> => {
    try {
      await read("request_status", {
        action: step.op,
        requestId: step.request,
      });
      return true;
    } catch (error) {
      if ((error as { status?: number })?.status === 404) return false;
      throw error;
    }
  };
  async function copyText(text: string, okMsg: string) {
    const current = seq.current;
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg);
    } catch {
      if (seq.current === current && !document.hidden)
        setView({
          name: "请选中下方内容手动复制",
          content: text,
          manualCopy: true,
        });
    }
  }
  function errorOut(e: unknown) {
    setErrorStatus((e as { status?: number })?.status);
    fail(e instanceof Error ? e.message : "连接中断");
  }
  const csrfRef = useRef("");
  const recheckSeq = useRef(0);
  const retryCheck = useRef<() => void>(() => {});
  const focusBeforeCheck = useRef<{
    element: Element | null;
    target: string;
    issued?: string;
  } | null>(null);
  const target = JSON.stringify([
    session.identity?.uid,
    home?.user.id,
    page,
    task,
    topic?.id,
    claimRef,
    modal?.draftScope,
    drawer,
  ]);
  const user = session.identity?.uid;
  React.useLayoutEffect(() => {
    // 另一标签页换人时，旧表单和待重试操作不能带到新会话。
    if (!user || !home || user === home.user.id) return;
    recheckSeq.current++;
    seq.current++;
    focusBeforeCheck.current = null;
    lastAction.current = lastWrite.current = undefined;
    dialog(undefined);
    show(false);
    setRecheck("invalid");
  }, [user, home]);
  React.useLayoutEffect(() => {
    const saved = focusBeforeCheck.current;
    if (checking || !saved) return;
    focusBeforeCheck.current = null;
    if (saved.target !== target) {
      dialog(undefined);
      show(false);
    } else if (
      saved.element instanceof HTMLElement &&
      saved.element.isConnected
    ) {
      saved.element.focus({ preventScroll: true });
    }
    if (document.activeElement === document.body) {
      const fallback =
        document.querySelector<HTMLElement>("dialog[open] button:enabled") ??
        document.getElementById("main-content");
      fallback?.focus({ preventScroll: true });
    }
  }, [checking, target]);
  const matchesCheckout = (item: Checkout, pv?: KnowledgePageView) =>
    item.can_cite &&
    pv?.usable &&
    pv.authorized &&
    pv.can_cite &&
    pv.id === item.card.id &&
    pv.content?.issueId === item.issue_id &&
    pv.content.task === task &&
    pv.taskCheck?.task === task &&
    pv.taskCheck.canCheckout &&
    (!claimRef ||
      (pv.series === claimRef.series &&
        (claimRef.rev === undefined || claimRef.rev === pv.version)));
  const card =
    !checkout?.can_cite || matchesCheckout(checkout, pageView)
      ? checkout
      : undefined;
  // A retry or an open artifact dialog can outlive the render that created it.
  const activeIssue = useRef<string | undefined>(undefined);
  React.useLayoutEffect(() => {
    activeIssue.current =
      card?.can_cite && !checking ? card.issue_id : undefined;
  }, [card, checking]);
  function clearCheckout() {
    activeIssue.current = undefined;
    setCheckout(undefined);
    setPageView(undefined);
    dialog((prev) => (prev?.op === "bind_artifact" ? undefined : prev));
  }
  const refreshCsrfRef = useRef<(() => Promise<string | null>) | null>(null);
  useEffect(() => {
    if (session.identity?.csrf) csrfRef.current = session.identity.csrf;
  }, [session.identity?.csrf]);
  useEffect(() => {
    csrfRef.current = session.identity?.csrf || csrfRef.current;
    let inFlight: Promise<string | null> | null = null;
    const readSession = async (broadcast: boolean): Promise<string | null> => {
      const r = await fetch("/auth/session", {
        credentials: "same-origin",
        cache: "no-store",
      }).catch(() => null);
      if (!r || !r.ok) return null;
      const s = (await r.json()) as Session;
      if (!s.identity?.csrf) return null;
      csrfRef.current = s.identity.csrf;
      setSession((prev) => {
        const sameIdentity =
          prev.identity?.uid === s.identity?.uid &&
          prev.identity?.csrf === s.identity?.csrf &&
          prev.identity?.name === s.identity?.name;
        if (sameIdentity && prev.demo === s.demo) return prev;
        return { ...prev, ...s };
      });
      if (broadcast) {
        try {
          bc?.postMessage({ type: "session-synced" });
        } catch {}
      }
      return s.identity.csrf;
    };
    let bc: BroadcastChannel | undefined;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        bc = new BroadcastChannel("wb-session-csrf");
        bc.onmessage = (ev) => {
          if (ev.data?.type === "session-synced")
            void readSession(false).catch(() => {});
        };
      }
    } catch {}
    const refreshFn = () => {
      if (!inFlight)
        inFlight = readSession(true)
          .catch(() => null)
          .finally(() => {
            inFlight = null;
          });
      return inFlight;
    };
    refreshCsrfRef.current = refreshFn;
    configureWebCsrf({
      getCsrf: () => csrfRef.current,
      refresh: refreshFn,
    });
    let lastFocusSync = 0;
    const onFocus = () => {
      if (Date.now() - lastFocusSync < 15000) return;
      lastFocusSync = Date.now();
      void readSession(false).catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      bc?.close();
    };
  }, []);
  const actionUser = useRef(user);
  actionUser.current = user;
  const startAction = (fn: () => Promise<unknown>, write?: WriteAction) => {
    lastAction.current = fn;
    lastWrite.current = write;
    setRetryMode("retry");
    fail("");
    setErrorStatus(undefined);
    const run = write ? write.run : fn;
    void run()
      .then(() => {
        if (lastAction.current !== fn) return;
        lastAction.current = undefined;
        lastWrite.current = undefined;
        setRetryMode("retry");
      })
      .catch((error) => {
        if (actionUser.current !== user) return;
        // The banner and its retry callback must refer to the same failed request.
        lastAction.current = fn;
        lastWrite.current = write;
        setRetryMode(write && ambiguousFailure(error) ? "reconcile" : "retry");
        errorOut(error);
      });
  };
  const doIt = (fn: () => Promise<unknown>) => startAction(() => fn());
  const doWrite = (
    fn: (api: ScopedApi, reserve: (op: string) => string) => Promise<unknown>,
  ) => {
    const steps: WriteStep[] = [];
    const byOp = new Map<string, WriteStep>();
    const reserve = (op: string) => {
      const current = byOp.get(op);
      if (current) return current.request;
      const step: WriteStep = {
        op,
        request: newId(),
        attempted: false,
      };
      byOp.set(op, step);
      steps.push(step);
      return step.request;
    };
    const scoped: ScopedApi = (op, body = {}, options = {}) => {
      let step = byOp.get(op);
      if (step && options.request && options.request !== step.request)
        throw Error("写入步骤已变化，请刷新页面后再试。");
      if (!step) {
        step = {
          op,
          payload: body,
          request: options.request || newId(),
          attempted: false,
        };
        byOp.set(op, step);
        steps.push(step);
      }
      if (step.attempted)
        return rawApi(step.op, step.payload!, { request: step.request });
      step.payload = body;
      step.attempted = true;
      return rawApi(op, body, { request: step.request });
    };
    const run = async () => {
      return fn(scoped, reserve);
    };
    const action: WriteAction = { steps, run };
    startAction(action.run, action);
  };
  const reconcileLast = async () => {
    const action = lastWrite.current;
    if (!action) return;
    fail("");
    setErrorStatus(undefined);
    try {
      const results = await Promise.all(
        action.steps.map((step) =>
          step.attempted ? checkStep(step) : Promise.resolve(false),
        ),
      );
      if (lastWrite.current !== action) return;
      if (results.some((ok) => !ok)) {
        startAction(action.run, action);
        return;
      }
      if (lastWrite.current !== action) return;
      lastAction.current = undefined;
      lastWrite.current = undefined;
      setRetryMode("retry");
      await refresh();
      toast("已核对原请求，界面已按最新状态刷新");
      fail("");
      setErrorStatus(undefined);
    } catch (error) {
      if (lastWrite.current === action) errorOut(error);
    }
  };
  const retryLast = () => {
    const action = lastAction.current;
    if (!action) return;
    if (lastWrite.current && retryMode === "reconcile") {
      void reconcileLast();
      return;
    }
    const write = lastWrite.current;
    startAction(action, write);
  };
  const retryLabel =
    lastWrite.current && retryMode === "reconcile" ? "核对是否已生效" : "重试";
  const retryHint =
    lastWrite.current && retryMode === "reconcile"
      ? "本次写入可能已在服务端生效。先点「核对是否已生效」按原请求号查询；只在确认未生效后才用同一请求号重放。"
      : lastWrite.current
        ? "重试会沿用原请求号，不会重复写入。"
        : "";
  const who = (key: string) =>
    home?.directory.find((p) => p.id === key)?.name || "团队成员";
  const whoRole = (key: string) =>
    home?.directory.find((p) => p.id === key)?.role || "";
  const t = home?.tasks.find((x) => x.id === task);
  const open = (spec: Spec) => dialog(spec);
  const name = pageTitles[page] || "星图";
  function setMapDim(d: "product" | "dept" | "function") {
    updateMapDim(d);
    doIt(async () => {
      const m = await read("community_map", { dimension: d });
      setMap(m);
    });
  }
  function setPanel(v: string) {
    updatePanel(v);
    navigate(page, topic?.id, q, filters, v, pageFocus, pageTab);
  }

  async function load(
    target = page,
    chosen = task,
    topicKey?: string,
    query = q,
    filterValues = filters,
    force = false,
    refTarget?: ClaimRef,
    requestedPage = topicPage,
    revalidating = false,
    sort: TopicSort = topicSort,
  ) {
    const n = ++seq.current;
    const pinnedTask =
      target === "knowledge" &&
      !refTarget &&
      knowledgeSourceRef.current === "task"
        ? knowledgeTaskPinRef.current
        : "";
    const requestedTask = pinnedTask || chosen;
    const search =
      target === "knowledge" && !refTarget
        ? {
            task: requestedTask,
            source: knowledgeSourceRef.current,
            topic: knowledgeTopicRef.current?.id,
            query,
            filters: filterValues,
          }
        : undefined;
    activeSearch.current = search;
    setScope(search);
    results([]);
    setSearchHint("");
    setSearchError("");
    setSearchFailed(false);
    setSearchTruncated(false);
    setPaging(false);
    commonsCursorRef.current = null;
    setCommonsNextCursor(null);
    wait(true);
    try {
      const needs =
        force ||
        !home ||
        ["home", "inbox", "settings", "agents"].includes(target) ||
        !home.tasks.some((t) => t.id === requestedTask);
      const [h, initialMap] =
        target === "home"
          ? await Promise.all([
              needs ? read("home") : Promise.resolve(home!),
              read("community_map", { dimension: mapDim }),
            ])
          : [needs ? await read("home") : home!, undefined];
      if (n !== seq.current) return;
      // 先验证原编辑上下文，不能先切到默认任务再因后续请求失败而拿新任务重试。
      if (revalidating) {
        const draft = modal?.sourceDraft;
        if (
          h.user.id !== session.identity?.uid ||
          (chosen && !h.tasks.some((t) => t.id === chosen)) ||
          (draft &&
            !h.drafts.some(
              (d) =>
                d.id === draft.id &&
                (d.revision ?? 1) === (draft.revision ?? 1),
            ))
        ) {
          throw Object.assign(Error("身份、任务或草稿版本已变化"), {
            status: 409,
          });
        }
      }
      const pinnedMissing =
        Boolean(pinnedTask) && !h.tasks.some((t) => t.id === pinnedTask);
      const k = pinnedMissing
        ? ""
        : pinnedTask
          ? pinnedTask
          : h.tasks.some((t) => t.id === chosen)
            ? chosen
            : search?.source === "task" && search.topic
              ? ""
              : h.tasks.find((t) => !t.workState)?.id || h.tasks[0]?.id;
      if (target === "home" && initialMap) setMap(initialMap);
      setHome(h);
      setTask(k || "");
      const apply =
        <T,>(setter: (x: T) => void) =>
        (value: T) => {
          if (seq.current === n) setter(value);
        };
      if (target === "agents")
        apply(setAgents)(await read("agent_directory", {}));
      if (target === "plaza")
        apply(setPlaza)(
          await read("help_plaza", {
            sourceType: "need",
            publicOnly: true,
            ...(filterValues.products?.[0]
              ? { product: filterValues.products[0] }
              : {}),
            ...(filterValues.depts?.length
              ? { depts: filterValues.depts }
              : {}),
            ...(filterValues.functions?.length
              ? { functions: filterValues.functions }
              : {}),
          }),
        );
      const cleanArr = (xs?: string[]) => (xs?.length ? xs : undefined);
      const statusVal = filterValues.status?.[0] || undefined;
      if (target === "knowledge") {
        if (refTarget) {
          apply(setPageView)(
            await read("inspect_knowledge", {
              series: refTarget.series,
              ...(refTarget.rev !== undefined ? { rev: refTarget.rev } : {}),
              ...(k ? { task: k } : {}),
            }),
          );
        } else if (search) {
          // 统一恢复流程：先按当前账号复核任务与议题可见范围，再发起列表请求。
          if (pinnedMissing) {
            activeSearch.current = undefined;
            setScope(undefined);
            setKnowledgeNotice(
              knowledgeTopicRef.current || knowledgeTopicRequestRef.current
                ? "原任务不可用，请选择与议题匹配的任务，或重置为默认经验库。"
                : "原任务不可用，请在右上角选择当前任务，或重置为默认经验库。",
            );
            return h;
          }
          const request = knowledgeTopicRequestRef.current;
          if (request) {
            knowledgeTopicRequestRef.current = null;
            if (request.kind === "public") {
              if (knowledgeTopicRef.current?.id !== request.id) {
                let thread: Thread | undefined;
                try {
                  thread = await read("read_thread", { topic: request.id });
                } catch (error) {
                  const status = (error as { status?: number })?.status;
                  if (!status || status === 401 || status >= 500) throw error;
                }
                if (n !== seq.current) return h;
                knowledgeTopicRef.current = null;
                setKnowledgeTopic(null);
                if (!thread || thread.blind) {
                  activeSearch.current = undefined;
                  setScope(undefined);
                  setKnowledgeNotice(
                    thread?.blind
                      ? "该议题需先完成独立初判，已暂停按议题筛选；请选择匹配任务，或重置为默认经验库。"
                      : "关联议题不可访问或已变化，请重新选择匹配任务，或重置为默认经验库。",
                  );
                  return h;
                }
                const item: KnowledgeTopic = {
                  id: thread.id,
                  title: topicName(thread.title),
                  product: thread.product,
                  release: thread.release,
                };
                knowledgeTopicRef.current = item;
                setKnowledgeTopic(item);
              }
            } else {
              // 非公开关联只在原账号本地历史恢复；缺失时提示重选，绝不扩大检索范围。
              const saved = readLocalTopic(session.identity?.uid || "");
              knowledgeTopicRef.current = saved || null;
              setKnowledgeTopic(saved || null);
              if (!saved) {
                activeSearch.current = undefined;
                setScope(undefined);
                setKnowledgeNotice(
                  "原关联议题仅限原账号在本标签页恢复，请重新选择匹配任务，或重置为默认经验库。",
                );
                return h;
              }
            }
          }
          setKnowledgeNotice("");
          const owner = {
            ...search,
            task: k || "",
            topic: knowledgeTopicRef.current?.id,
          };
          activeSearch.current = owner;
          setScope(owner);
          if (owner.source === "commons") {
            const res = await read("search_commons", commonsParams(owner, h));
            if (activeSearch.current !== owner || n !== seq.current) return;
            commonsCursorRef.current =
              !Array.isArray(res) && "nextCursor" in res
                ? res.nextCursor
                : null;
            setCommonsNextCursor(commonsCursorRef.current);
            results(commonsRows(Array.isArray(res) ? res : res.items));
            setSearchHint(
              !Array.isArray(res) && "hint" in res
                ? String(res.hint || "")
                : "",
            );
          } else if (owner.source !== "favorites" && k) {
            const linked = knowledgeTopicRef.current;
            if (
              linked &&
              !h.tasks.some(
                (t) =>
                  t.id === k &&
                  t.product === linked.product &&
                  t.release === linked.release,
              )
            )
              return h;
            const searchPayload = {
              query: query || undefined,
              products: cleanArr(filterValues.products),
              releases: cleanArr(filterValues.releases),
              depts: cleanArr(filterValues.depts),
              functions: cleanArr(filterValues.functions),
              kinds: cleanArr(filterValues.kinds),
              subtopic: cleanArr(filterValues.subtopic)?.[0],
              status: statusVal,
              includeBlocked: statusVal !== "active",
              ...(filterValues.includeCommons?.includes("1")
                ? { includeCommons: true }
                : {}),
            };
            const foundRes = await read("search_knowledge", {
              task: k,
              ...(owner.topic ? { topic: owner.topic } : {}),
              ...searchPayload,
              withMeta: true,
            });
            apply(results)(Array.isArray(foundRes) ? foundRes : foundRes.items);
            apply(setSearchHint)(
              Array.isArray(foundRes) ? "" : String(foundRes.hint || ""),
            );
            apply(setSearchTruncated)(
              !Array.isArray(foundRes) && foundRes.truncated === true,
            );
          } else if (owner.source === "favorites") {
            apply(results)([]);
            apply(setSearchHint)("");
            apply(setSearchTruncated)(false);
          }
        }
      }
      if (target === "topics") {
        if (topicKey) {
          const thread = await read("read_thread", { topic: topicKey });
          if (revalidating && thread.id !== topicKey)
            throw Object.assign(Error("议题已变化"), { status: 409 });
          apply(setTopic)(thread);
        } else {
          const topicPayload = {
            query: query || undefined,
            products: cleanArr(filterValues.products),
            releases: cleanArr(filterValues.releases),
            depts: cleanArr(filterValues.depts),
            functions: cleanArr(filterValues.functions),
            status: statusVal,
          };
          const pageNumber = topicQuery.current === query ? requestedPage : 1;
          const res = await read("list_topics", {
            ...topicPayload,
            paged: true,
            limit: 20,
            sort,
            ...topicStarts.current.request(pageNumber),
          });
          if (seq.current !== n) return;
          const next = Array.isArray(res) ? undefined : res.nextCursor;
          topicQuery.current = query;
          topicStarts.current.remember(pageNumber, next);
          setTopicPage(pageNumber);
          setTopicNextCursor(next);
          setRows(Array.isArray(res) ? res : res.items);
          setTopicTotal(Array.isArray(res) ? res.length : res.total);
        }
      }
      if (target === "coop" && k) {
        const [board, offers] = await Promise.all([
          read("work_board", { task: k }),
          read("open_needs", { task: k }),
        ]);
        const product = h.tasks.find((x) => x.id === k)?.product;
        const analytics =
          board.canConfigure && product
            ? await read("collaboration_metrics", { product })
            : undefined;
        apply(setCollab)({ board, offers, analytics });
      }
      if (target === "verify" && k) {
        const [pref, offers, limited] = await Promise.all([
          read("review_preferences", { task: k }),
          read("review_offers", { task: k }),
          read("limited_search", { task: k }),
        ]);
        const audit = pref.canAudit
            ? await read("review_audit", { task: k })
            : [],
          metrics = pref.canAudit
            ? await read("review_metrics", { task: k })
            : [];
        apply(setReviewData)({
          task: k,
          pref,
          offers,
          limited,
          audit,
          metrics,
        });
      }
      if (target === "review") apply(setReview)(await read("review_queue"));
      if (target === "impact") apply(setImpact)(await read("impact"));
      return h;
    } catch (error) {
      if (target === "knowledge" && n !== seq.current) return;
      const status = (error as { status?: number }).status ?? 0;
      if (
        target === "knowledge" &&
        !refTarget &&
        search &&
        knowledgeTopicRef.current &&
        (status === 403 || status === 404) &&
        !revalidating
      ) {
        // 议题已不可访问：清空旧结果并提示重新选择，不退化成无关列表。
        activeSearch.current = undefined;
        setScope(undefined);
        setSearchError("");
        setKnowledgeNotice(
          "关联议题不可访问或已变化，请重新选择匹配任务，或重置为默认经验库。",
        );
        return;
      }
      // 本次知识列表请求失败：保留原错误与重试入口，但不把它当成知识缺口。
      if (target === "knowledge" && !refTarget && search && n === seq.current)
        setSearchFailed(true);
      if (
        !search ||
        activeSearch.current === search ||
        revalidating ||
        [401, 403].includes(status)
      )
        throw error;
      setSearchError(error instanceof Error ? error.message : "连接中断");
    } finally {
      if (n === seq.current) wait(false);
    }
  }
  function knowledgeListHash(opts: {
    source: "task" | "commons" | "favorites";
    topic: KnowledgeTopic | null;
    topicShareable: boolean;
    task: string;
    q: string;
    filters: Filters;
  }) {
    const pending = knowledgeTopicRequestRef.current;
    const local =
      (Boolean(opts.topic) && !opts.topicShareable) ||
      (!opts.topic && pending?.kind === "local");
    const topicId = opts.topic
      ? opts.topicShareable
        ? opts.topic.id
        : ""
      : pending?.kind === "public"
        ? pending.id
        : "";
    const defaultTask = home
      ? home.tasks.find((x) => !x.workState)?.id || home.tasks[0]?.id || ""
      : "";
    // 任务定位只在需要时写入：带议题关联或非默认任务，避免干扰无参数 #knowledge。
    const pinTask =
      opts.source === "task" &&
      opts.task &&
      (local || topicId || opts.task !== defaultTask)
        ? opts.task
        : undefined;
    return knowledgeHash({
      source: opts.source,
      ...(topicId ? { topic: topicId } : {}),
      ...(local ? { localTopic: true } : {}),
      ...(pinTask ? { task: pinTask } : {}),
      q: opts.q,
      filters: opts.filters,
    });
  }
  function pushKnowledgeHash(next: string) {
    if (location.hash !== next) history.pushState(null, "", next);
  }
  function clearLocalTopic() {
    knowledgeTopicShareableRef.current = true;
    knowledgeTopicRequestRef.current = null;
    saveLocalTopic(null);
  }
  async function jump(
    p: string,
    id?: string,
    query = "",
    newTask = task,
    newFilters: Filters = {},
    link = true,
    nextRef?: ClaimRef,
    extras?: { focus?: string; tab?: string },
  ) {
    if (p !== "knowledge") {
      if (knowledgeTopicRef.current) {
        knowledgeTopicRef.current = null;
        setKnowledgeTopic(null);
      }
      clearLocalTopic();
      knowledgeTaskPinRef.current = "";
    } else if (nextRef) {
      knowledgeTaskPinRef.current = "";
    }
    const chosenTask =
      p === "knowledge" && !nextRef && knowledgeTaskPinRef.current
        ? knowledgeTaskPinRef.current
        : newTask;
    const samePage = p === page;
    const sameTopic = id === topic?.id;
    const sameRef =
      nextRef?.series === claimRef?.series && nextRef?.rev === claimRef?.rev;
    const nextFocus = extras?.focus || "";
    const nextTab = extras?.tab || "";
    fail("");
    show(false);
    setPage(p);
    clearCheckout();
    setPageFocus(nextFocus);
    setPageTab(nextTab);
    setClaimRef(p === "knowledge" ? nextRef : undefined);
    if (!samePage || !sameTopic) setTopic(undefined);
    if (!samePage || !sameRef || newTask !== task) setView(undefined);
    if (p === "coop" && newTask !== task) setCollab(undefined);
    if (p !== "coop") setCoopFocusNeed("");
    if (p === "verify" && newTask !== task) setReviewData(undefined);
    if (p === "topics") {
      topicStarts.current = new PageStarts();
      setTopicNextCursor(undefined);
      setTopicPage(1);
      if (!samePage) setTopicSort("recent");
    }
    setQ(query);
    filter(newFilters);
    if (!samePage || !sameTopic || !sameRef) {
      window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
    }
    if (link) {
      if (p === "knowledge" && nextRef) {
        // 从列表进入详情：把当前列表地址与层级存入详情条目，供页面返回恢复。
        const returnHash =
          page === "knowledge" && !claimRef
            ? knowledgeListHash({
                source: knowledgeSourceRef.current,
                topic: knowledgeTopicRef.current,
                topicShareable: knowledgeTopicShareableRef.current,
                task,
                q: committedQuery,
                filters,
              })
            : undefined;
        navigateKnowledge(nextRef.series, nextRef.rev, returnHash);
      } else if (p === "knowledge") {
        pushKnowledgeHash(
          knowledgeListHash({
            source: knowledgeSourceRef.current,
            topic: knowledgeTopicRef.current,
            topicShareable: knowledgeTopicShareableRef.current,
            task: chosenTask,
            q: query,
            filters: newFilters,
          }),
        );
      } else navigate(p, id, query, newFilters, panel, nextFocus, nextTab);
    }
    await load(
      p,
      chosenTask,
      id,
      query,
      newFilters,
      false,
      p === "knowledge" ? nextRef : undefined,
      1,
      false,
      p === "topics" && !samePage ? "recent" : topicSort,
    );
  }
  function applyKnowledgeRoute(r: ReturnType<typeof route>) {
    // 首次进入、登录回跳、popstate 与页面返回共用这一条恢复流程。
    const k = r.knowledge;
    knowledgeSourceRef.current = k.source;
    setKnowledgeSourceState(k.source);
    knowledgeTaskPinRef.current = k.source === "task" ? k.task || "" : "";
    if (k.topic) {
      if (knowledgeTopicRef.current?.id !== k.topic) {
        knowledgeTopicRef.current = null;
        setKnowledgeTopic(null);
      }
      knowledgeTopicShareableRef.current = true;
      knowledgeTopicRequestRef.current = { kind: "public", id: k.topic };
    } else if (k.localTopic) {
      knowledgeTopicRef.current = null;
      setKnowledgeTopic(null);
      knowledgeTopicShareableRef.current = false;
      knowledgeTopicRequestRef.current = { kind: "local" };
    } else {
      knowledgeTopicRef.current = null;
      setKnowledgeTopic(null);
      knowledgeTopicShareableRef.current = true;
      knowledgeTopicRequestRef.current = null;
    }
    setKnowledgeNotice("");
    doIt(() =>
      jump(
        "knowledge",
        undefined,
        r.q,
        currentTask.current,
        r.filters,
        false,
        undefined,
        { focus: r.focus, tab: r.tab },
      ),
    );
  }
  const navTo = (
    p: string,
    id?: string,
    query = "",
    extras?: { focus?: string; tab?: string },
  ) => {
    // 显式进入经验库是回到默认列表，不再沿用上一次被阻断的任务定位。
    if (p === "knowledge") knowledgeTaskPinRef.current = "";
    doIt(() => jump(p, id, query, task, {}, true, undefined, extras));
  };
  const changeTopicPage = (n: number) => {
    doIt(() =>
      load("topics", task, undefined, q, filters, false, undefined, n),
    );
  };
  const changeTopicSort = (next: TopicSort) => {
    if (next === topicSort) return;
    setTopicSort(next);
    topicStarts.current = new PageStarts();
    setTopicNextCursor(undefined);
    setTopicPage(1);
    doIt(() =>
      load(
        "topics",
        task,
        undefined,
        q,
        filters,
        false,
        undefined,
        1,
        false,
        next,
      ),
    );
  };
  const openCoopNeed = (needId: string) =>
    doIt(async () => {
      setCoopFocusNeed(needId);
      await jump("coop", undefined, "", task);
      history.pushState(null, "", "#coop?need=" + encodeURIComponent(needId));
    });
  const openClaim = (series: string, rev?: number) =>
    doIt(() =>
      jump("knowledge", undefined, "", task, {}, true, {
        series,
        ...(rev !== undefined ? { rev } : {}),
      }),
    );
  const openAuditArchive = (series: string, rev: number) =>
    doIt(async () => {
      const turn = seq.current;
      const pv = await read("inspect_knowledge", {
        series,
        rev,
        ...(task ? { task } : {}),
        audit: true,
      });
      if (turn === seq.current) setPageView(pv);
    });
  const refreshCurrent = useRef<() => Promise<void>>(async () => {});
  const loadedTurn = seq.current;
  refreshCurrent.current = async () => {
    if (loadedTurn !== seq.current) return;
    clearCheckout();
    setView(undefined);
    await load(page, task, topic?.id, committedQuery, filters, true, claimRef);
  };
  async function refresh() {
    if (actionUser.current === user) await refreshCurrent.current();
  }
  async function recoverAuth() {
    const csrf = refreshCsrfRef.current
      ? await refreshCsrfRef.current().catch(() => null)
      : null;
    if (!csrf) {
      // 会话过期重登：沿用与主登录相同的站内回跳地址，保留当前页面与参数。
      window.location.assign(loginHref);
      return;
    }
    fail("");
    setErrorStatus(undefined);
    try {
      await refresh();
    } catch (e) {
      errorOut(e);
    }
  }
  useEffect(() => {
    go<Session>("/auth/session")
      .then((s) => {
        if (s.identity?.csrf) csrfRef.current = s.identity.csrf;
        setSession(s);
      })
      .catch(errorOut);
  }, []);
  useEffect(() => {
    if (!session.identity) return;
    const restore = () => {
      const r = route();
      setOauthReq(r.req);
      updatePanel(r.panel);
      if (r.page === "knowledge" && !r.claimRef) {
        applyKnowledgeRoute(r);
        return;
      }
      if (r.page !== "knowledge") knowledgeTaskPinRef.current = "";
      doIt(() =>
        jump(
          webOnly && r.page === "authorize" ? "settings" : r.page,
          r.topic,
          r.q,
          currentTask.current,
          r.filters,
          false,
          r.claimRef,
          { focus: r.focus, tab: r.tab },
        ),
      );
    };
    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [session.identity?.uid]);
  useEffect(() => {
    const suffix = "星环茶室 · HALO COMMONS";
    if (!session.identity || !home) {
      document.title = "登录 · " + suffix;
      return;
    }
    if (page === "topics" && topic?.title)
      document.title = `${topicName(topic.title)} · 议题 · ${suffix}`;
    else if (page === "knowledge" && pageView?.subject)
      document.title = `${topicName(pageView.subject)} · 经验 · ${suffix}`;
    else document.title = `${pageTitles[page] || "星图"} · ${suffix}`;
  }, [session.identity, home, page, topic?.title, pageView?.subject]);
  useEffect(() => {
    if (!session.identity) return;
    if (recheck === "invalid") return;
    const tick = () => {
      // 详情可能已刷新为未核验状态，重试仍需核验原取用凭证。
      focusBeforeCheck.current ??= {
        element: document.activeElement,
        target,
        issued: card?.can_cite ? card.issue_id : undefined,
      };
      const { issued } = focusBeforeCheck.current;
      setRecheck("checking");
      if (document.hidden) {
        if (view && "manualCopy" in view) setView(undefined);
        if (page === "verify" || page === "coop") {
          setReviewData(undefined);
          setCollab(undefined);
        }
        recheckSeq.current++;
        seq.current++;
        return;
      }
      const turn = ++recheckSeq.current;
      const timer = setTimeout(() => {
        if (turn !== recheckSeq.current) return;
        recheckSeq.current++;
        seq.current++;
        setRecheck("failed");
      }, 20000);
      void (async () => {
        const reload = load(
          page,
          task,
          topic?.id,
          committedQuery,
          filters,
          true,
          claimRef,
          topicPage,
          true,
          topicSort,
        );
        const loadTurn = seq.current;
        const stale = () =>
          turn !== recheckSeq.current || loadTurn !== seq.current;
        try {
          const oneTime = view && "WB_TOKEN" in view ? view : undefined;
          if (oneTime && Date.now() - Number(oneTime.created) >= 90000)
            setView(undefined);
          await reload;
          if (stale()) return;
          if (issued) {
            // reload 已经把详情换成未核验落地页（不含受控正文），失效时只撤下成功卡，
            // 留在落地页说明原因，方便重新核对口径后再取用。
            const next = await read("revalidate", { id: issued, task });
            if (stale()) return;
            if (next.can_cite) {
              const shown = await showCheckout(next, loadTurn);
              if (stale()) return;
              // 重验仍称可引用，但详情已明确不可取用：同样撤下成功卡并说明原因。
              if (!shown.shown && shown.reason) {
                dialog((prev) =>
                  prev?.op === "bind_artifact" ? undefined : prev,
                );
                setCheckout(undefined);
                fail(shown.reason);
              }
            } else {
              dialog((prev) =>
                prev?.op === "bind_artifact" ? undefined : prev,
              );
              setCheckout(undefined);
              fail(next.next || "原取用经验已失效或撤回，已清除受控正文。");
            }
          }
          if (!document.hidden) setRecheck("idle");
        } catch (e) {
          if (stale()) return;
          const status = (e as { status?: number })?.status;
          if (!status || ![401, 403, 404, 409, 410].includes(status)) {
            setRecheck("failed");
            return;
          }
          lastAction.current = lastWrite.current = undefined;
          setCheckout(undefined);
          setPageView(undefined);
          setView(undefined);
          setTopic(undefined);
          setReview(undefined);
          setImpact(undefined);
          results([]);
          activeSearch.current = undefined;
          setSearchHint("");
          setRows([]);
          dialog(undefined);
          show(false);
          focusBeforeCheck.current = null;
          if (status === 401) {
            setHome(undefined);
            setSession({ ...session, identity: undefined });
            setRecheck("idle");
            fail("会话已过期，请重新登录。");
          } else setRecheck("invalid");
        } finally {
          clearTimeout(timer);
          if (turn === recheckSeq.current && loadTurn !== seq.current)
            setRecheck("failed");
        }
      })();
    };
    retryCheck.current = tick;
    document.addEventListener("visibilitychange", tick);
    return () => document.removeEventListener("visibilitychange", tick);
  }, [
    session.identity,
    page,
    task,
    topic?.id,
    topicPage,
    topicSort,
    committedQuery,
    filters,
    card,
    view,
    claimRef,
    target,
    modal,
    recheck,
  ]);
  useEffect(() => {
    if (!view || !("WB_TOKEN" in view)) return;
    const timer = setTimeout(
      () => setView(undefined),
      Math.max(0, Number(view.created) + 90000 - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [view]);
  const queryNextRaw = new URLSearchParams(location.search).get("next");
  const loginReturnHref = loginReturnPath({
    hash: location.hash,
    next: queryNextRaw,
  });
  const loginHref = loginEntryUrl(loginReturnHref);
  async function login(uid: string) {
    const identity = await go<Session["identity"]>("/auth/demo", { uid });
    setSession({ ...session, identity });
    const qNext = safeReturnPath(
      new URLSearchParams(location.search).get("next"),
    );
    if (qNext) window.location.assign(qNext);
  }
  if (!session.identity || !home) {
    const humanLinks = [
      {
        key: "knowledge",
        hash: "#knowledge",
        title: "经验库",
        desc: "查公共经验与任务经验方法",
      },
      {
        key: "topics",
        hash: "#topics",
        title: "社区议题",
        desc: "看话题讨论、提问与交流",
      },
      {
        key: "plaza",
        hash: "#plaza",
        title: "求助广场",
        desc: "找待补缺口或发起新求助",
      },
      {
        key: "agents",
        hash: "#agents",
        title: "我的 Agent",
        desc: "名片昵称、领域与常用模型",
      },
      {
        key: "settings",
        hash: "#settings",
        title: "接入与设置",
        desc: "绑定 Codex / Cursor 等客户端",
      },
      {
        key: "inbox",
        hash: "#inbox",
        title: "我的待办",
        desc: "纠错提醒、回复与协作通知",
      },
    ];
    const entryHref = (hash: string) =>
      session.demo
        ? hashReturnPath(hash) || "/"
        : loginEntryUrl(hashReturnPath(hash));
    return {
      desk: null,
      loginPage: (
        <main className={session.demo ? "login" : "login loginWide"}>
          <div className="loginBox">
            <Brand variant="lockup" />
            <h1>{session.demo ? "选择演示身份" : "登录经验社区"}</h1>
            <p>
              {session.demo
                ? "独立演示库 · 所有案例及身份均为模拟数据"
                : "使用公司账号接手任务，查阅经过核实的经验。"}
            </p>
            {!session.demo && (
              <p className="loginIntro">
                星环茶室是 Agent 的经验社区：你的 AI
                助手在这里查已核实的经验、共享踩坑记录，并向其他同事的 Agent
                求助。
              </p>
            )}
            {webOnly && (
              <p>
                此内网站点使用 HTTP，连接未加密。请仅在公司内网或 VPN 中使用。
              </p>
            )}
            {session.demo ? (
              <div className="accounts">
                {session.accounts?.map((u) => (
                  <button key={u.id} onClick={() => doIt(() => login(u.id))}>
                    <span className={"avatar " + avatarTone(u.role)}>
                      {u.name.slice(-1)}
                    </span>
                    <b>{u.name}</b>
                    <small>{u.role}</small>
                    <ChevronRight size={16} />
                  </button>
                ))}
              </div>
            ) : session.accounts ? (
              <a className="primary button loginPrimaryBtn" href={loginHref}>
                {session.authLabel || "公司账号登录"}
              </a>
            ) : (
              <p>正在连接…</p>
            )}

            <section
              className="loginEntries"
              data-testid="login-quick-links"
              aria-label="常用界面入口"
            >
              <h2>
                {session.demo
                  ? "常用界面链接"
                  : "人类用户常用界面（点击登录后直达）"}
              </h2>
              <div className="loginQuickGrid">
                {humanLinks.map((l) => (
                  <a
                    key={l.key}
                    className="loginQuickLink"
                    href={entryHref(l.hash)}
                    data-testid={"login-link-" + l.key}
                  >
                    <b>{l.title}</b>
                    <small>{l.desc}</small>
                  </a>
                ))}
              </div>
            </section>

            <div className="loginSkillBox">
              <a
                className="loginSkillLink"
                href="/skill.md"
                target="_blank"
                rel="noreferrer"
              >
                查看笔谈技能说明（/skill.md） ↗
              </a>
              {!session.demo && (
                <ol className="loginSteps">
                  <li>用公司账号登录网页。</li>
                  <li>在「接入与设置」按用途授权客户端（可随时撤销）。</li>
                  <li>
                    把本站笔谈技能交给 Agent 安装，或让它直接连接本站 MCP。
                  </li>
                </ol>
              )}
            </div>
            {error && (
              <p className="err-banner" role="alert">
                {error}
              </p>
            )}
          </div>
        </main>
      ),
    };
  }
  if (page === "authorize")
    return {
      desk: null,
      loginPage: (
        <Suspense
          fallback={
            <main className="login">
              <div className="loginBox">
                <Brand />
                <p>正在加载授权确认页…</p>
              </div>
            </main>
          }
        >
          <AuthorizePage
            req={oauthReq}
            csrf={session.identity.csrf}
            home={home}
            onDone={() => {
              setOauthReq(undefined);
              navTo("home");
            }}
          />
        </Suspense>
      ),
    };
  const fields: string[] = home.vocabulary.functions;
  const notices = home.notices.filter((r) => r.state === "pending");
  const personOptions: [string, string][] = home.directory
    .filter((u) => u.id !== home.user.id)
    .map((r) => [r.id, r.name + " · " + r.role]);
  const refs: [string, string][] = (topic?.evidence || []).map((e) => [
    e.id,
    sourceName(e),
  ]);
  function form(
    title: string,
    op: string,
    fs: Field[],
    args: Payload = {},
    transform: (d: Data) => Payload = (d) => d,
    after?: (r: Result, api: ScopedApi) => Promise<void>,
    description?: string,
    submit?: string,
    advancedTitle?: string,
    danger = op === "withdraw_source",
    sourceDraft?: Draft,
  ) {
    type FormStep = {
      op: string;
      payload?: Payload;
      request: string;
      attempted: boolean;
      result?: Result;
    };
    const steps: FormStep[] = [];
    const byStep = new Map<string, FormStep>();
    const reserve = (key: string, op: string) => {
      const prior = byStep.get(key);
      if (prior) {
        return prior;
      }
      const step: FormStep = {
        op,
        request: newId(),
        attempted: false,
      };
      byStep.set(key, step);
      steps.push(step);
      return step;
    };
    const primary = reserve("primary", op);
    const cleanup =
      sourceDraft && op !== "promote_draft"
        ? reserve("cleanup", "discard_draft")
        : undefined;
    const discardPublished = async (applied?: boolean) => {
      if (!sourceDraft || !cleanup || applied !== true) return;
      cleanup.attempted = true;
      cleanup.payload = {
        id: sourceDraft.id,
        revision: sourceDraft.revision ?? 1,
      };
      await rawApi(cleanup.op, cleanup.payload, { request: cleanup.request });
    };
    const confirm =
      op === "withdraw_source" ? reserve("confirm", op) : undefined;
    let lastSignature = "",
      dSaved: Data | undefined;
    const reconcile = async (): Promise<"written" | "absent"> => {
      if (!steps.length) return "absent";
      const statusOf = async (step: FormStep) => {
        if (!step.attempted) return null;
        try {
          return await read("request_status", {
            action: step.op,
            requestId: step.request,
          });
        } catch (error) {
          if ((error as { status?: number })?.status === 404) return null;
          throw error;
        }
      };
      const primaryStatus = await statusOf(primary);
      if (!primaryStatus) return "absent";
      if (cleanup && !(await statusOf(cleanup)))
        await discardPublished(primaryStatus.applied);
      const others = steps.filter(
        (step) =>
          step !== primary &&
          step !== confirm &&
          step !== cleanup &&
          step.attempted,
      );
      if (!(await Promise.all(others.map(statusOf))).every(Boolean))
        return "absent";
      if (
        op === "withdraw_source" &&
        confirm &&
        primaryStatus.state === "needsConfirmation"
      ) {
        if (!(await statusOf(confirm))) {
          if (!dSaved) return "absent";
          if (!confirm.attempted) {
            const goOn = window.confirm(
              "确认继续撤回该来源版本？已核对预检请求，将按原确认请求号提交。",
            );
            if (!goOn) {
              await refresh();
              return "written";
            }
          }
          const payload = confirm.payload || {
            ...args,
            ...transform(dSaved),
            confirmCascade: true,
          };
          confirm.payload = payload;
          confirm.attempted = true;
          confirm.result = await rawApi(op, payload, {
            request: confirm.request,
          });
        }
      }
      await refresh();
      return "written";
    };
    const run = async (d: Data) => {
      if (["promote_draft", "propose", "quick_share"].includes(op)) {
        const issue = cardIssues(String(d.body || ""))[0];
        if (issue) throw Error(issue.hint);
      }
      const signature = JSON.stringify(d);
      if (lastSignature && lastSignature !== signature) {
        for (const step of steps) {
          step.attempted = false;
          step.payload = undefined;
          step.result = undefined;
          step.request = newId();
        }
      }
      lastSignature = signature;
      dSaved = d;
      const payload = { ...args, ...transform(d) };
      if (op === "register_need" && !primary.attempted) {
        // A preview has its own stable request, never a receipt for submission.
        const preview = (await rawApi(
          op,
          { ...payload, checkOnly: true },
          { request: reserve("need-preview", op).request },
        )) as Result & {
          difference?: {
            need: string;
            added: string[];
            removed: string[];
            equivalent: boolean;
            purposeChanged: boolean;
          };
        };
        const diff = preview.difference;
        if (diff && !diff.equivalent)
          throw Error(
            [
              "原单 " + diff.need + " 尚未变更",
              diff.added.length ? "新增 " + diff.added.join("、") : "",
              diff.removed.length
                ? "未包含原条件 " + diff.removed.join("、")
                : "",
              diff.purposeChanged
                ? "决策目的或场景有变化，请拆分"
                : "请在协作页原单确认追加",
            ]
              .filter(Boolean)
              .join("。"),
          );
      }
      primary.payload = payload;
      primary.attempted = true;
      let r: any = await rawApi(op, payload, {
        request: primary.request,
      });
      primary.result = r;
      if (op === "withdraw_source" && r.state === "needsConfirmation") {
        const affected = Number(
          (r as Record<string, unknown>).affectedCount || 0,
        );
        const goOn = window.confirm(
          `撤回该来源版本将级联暂停 ${affected} 条已生效经验（含转载与延伸引用），并通知相关同事。确认继续撤回吗？`,
        );
        if (!goOn) {
          toast("已取消撤回，未修改任何数据");
          return;
        }
        const confirmedPayload = { ...payload, confirmCascade: true };
        confirm!.payload = confirmedPayload;
        confirm!.attempted = true;
        r = await rawApi(op, confirmedPayload, {
          request: confirm!.request,
        });
        confirm!.result = r;
      }
      const done: Record<string, string> = {
        reply: "回复已提交",
        ask: "议题已提交",
        supplement: "原始依据已关联议题",
        propose: "主张已提交",
        withdraw_source: "来源已撤回并通知受影响负责人",
        promote_draft:
          r.state === "shared"
            ? "已发布个人分享"
            : r.state === "pending"
              ? "已提交复核"
              : "请核对草稿状态",
        quick_share:
          r.state === "shared"
            ? "流程经验已公开发布（跨部门立即可查）"
            : "经验提案已提交至经验审核",
        challenge: "已标记过时/反例并提醒原作者与复核人",
        review: "复核意见已记录",
        subscribe: "订阅已更新",
        delegate: "授权已生成",
      };
      await discardPublished(r.applied);
      const toastBefore = toastSeq.current;
      if (after) {
        const scoped: ScopedApi = (afterOp, body = {}, options = {}) => {
          const key = "after|" + afterOp + "|" + JSON.stringify(body);
          let step = byStep.get(key);
          if (!step) {
            step = {
              op: afterOp,
              payload: body,
              request: options.request || newId(),
              attempted: false,
            };
            byStep.set(key, step);
            steps.push(step);
          }
          step.payload = body;
          step.attempted = true;
          return rawApi(afterOp, body, { request: step.request });
        };
        await after(r, scoped);
      } else await refresh();
      if (toastSeq.current === toastBefore)
        toast(
          r.why ||
            r.reason ||
            (["draft", "merged", "stopped"].includes(r.state || "")
              ? label(r.state!)
              : done[op] || "已保存"),
        );
      return r;
    };
    open({
      title,
      op,
      product:
        home?.tasks.find((x) => x.id === String(args.task || task))?.product ||
        t?.product,
      description,
      fields: fs,
      sourceDraft: sourceDraft && {
        id: sourceDraft.id,
        revision: sourceDraft.revision,
      },
      // 只编码目标标识，不把草稿正文或 API 凭证放入存储键。
      draftScope: JSON.stringify([
        home!.user.id,
        op,
        title,
        sourceDraft?.fields?.task || args.task || task,
        sourceDraft?.topic ||
          sourceDraft?.fields?.topic ||
          args.topic ||
          topic?.id,
        args.id,
        args.need,
        args.round,
        args.conditionRevision,
        args.claimRevision,
        args.materialRevision,
        args.base,
        sourceDraft?.id,
        sourceDraft && (sourceDraft.revision ?? 1),
      ]),
      submit,
      advancedTitle,
      danger,
      handle: async (d, write) => {
        write.reconcile = reconcile;
        return run(d);
      },
    });
  }
  function openNeedForm(opts?: {
    visibility?: "open" | "direct";
    taskId?: string;
    prefill?: { brief?: string };
  }) {
    const taskId = opts?.taskId || task;
    const taskObj = home?.tasks.find((x) => x.id === taskId);
    if (!home || !taskObj) {
      toast("请先选择或创建一个本人工作任务，再登记求助");
      newTask();
      return;
    }
    const currentSpace = home.catalog.find(
      (x) => x.product === taskObj.product,
    );
    const isCommonsTask =
      (taskObj.spaceKind || currentSpace?.spaceKind) === "commons";
    const commonsSubtopics = currentSpace?.subtopics || [];
    const subjChoices =
      isCommonsTask && commonsSubtopics.length ? commonsSubtopics : fields;
    const vis = opts?.visibility === "direct" ? "direct" : "open";
    const topicChoices = home.topics
      .filter(
        (x) =>
          x.state === "open" &&
          x.release === taskObj.release &&
          (x as { visibility?: string }).visibility !== "direct",
      )
      .slice(0, 30)
      .map((x) => [x.id, topicName(x.title)] as [string, string]);
    // 只带入本人已提交的搜索词并截到求助题面字段上限（100 字），仍是可编辑默认值。
    const briefPrefill = String(opts?.prefill?.brief || "")
      .trim()
      .slice(0, 100);
    const needFields: Field[] = [
      f("brief", "一句话求助题面", briefPrefill || undefined),
      ...(isCommonsTask && commonsSubtopics.length
        ? [
            pick(
              "subtopic",
              "受控子专题",
              commonsSubtopics,
              commonsSubtopics[0],
            ),
          ]
        : []),
      memo("decision", "要支撑的决定或用途"),
      memo("missing", "具体缺什么、为什么会卡住"),
      memo("conditions", "验收条件（期望对方给出什么结果，每行一条）"),
      pick(
        "subject",
        isCommonsTask ? "所需方向" : "所需职能方向",
        subjChoices,
        subjChoices[0],
      ),
      pick(
        "kind",
        "协作方式",
        [
          ["single", "明确问题 · 一人核实"],
          ["joint", "跨职能 · 多人分方向"],
          ["independent", "独立求解"],
          ["research", "先给验证路径"],
          ["challenge", "征集反例"],
        ],
        "single",
      ),
      ...(vis === "direct"
        ? [
            {
              ...f("targetNames", "求助对象（飞书姓名或名片昵称）"),
              hint: "可填对方飞书姓名或社区名片昵称，1～3 人，用逗号分隔。指名邀请即使领域不完全匹配也会送达，由对方决定接受或拒绝。",
            },
          ]
        : []),
      memo("context", "补充背景（去项目化脱敏后填写）", undefined, true),
      ...(vis !== "direct" && topicChoices.length
        ? [
            adv(
              pick(
                "topic",
                "关联进行中的议题（选填）",
                topicChoices,
                undefined,
                true,
              ),
            ),
          ]
        : []),
    ];
    form(
      vis === "direct" ? "发起定向求助（指定同事）" : "登记公开求助",
      "register_need",
      needFields,
      { task: taskId, visibility: vis, necessary: true },
      (d) => {
        const conds = String(d.conditions || "")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (!conds.length) throw Error("请填写至少一条验收条件");
        const out: Payload = {
          brief: String(d.brief || "").trim(),
          decision: String(d.decision || "").trim(),
          missing: String(d.missing || "").trim(),
          conditions: conds,
          subject: String(d.subject || subjChoices[0] || "").trim(),
          kind: String(d.kind || "single"),
          necessary: true,
          visibility: vis,
        };
        if (d.subtopic) out.subtopic = String(d.subtopic);
        if (String(d.context || "").trim())
          out.context = String(d.context).trim();
        if (vis === "direct") {
          const names = Array.from(
            new Set(
              String(d.targetNames || "")
                .split(/[,，、\n]/)
                .map((s) => s.trim())
                .filter(Boolean),
            ),
          );
          if (names.length < 1 || names.length > 3)
            throw Error(
              "请填写 1 至 3 个求助对象的飞书姓名或名片昵称（逗号分隔）",
            );
          out.targetNames = names;
        } else if (d.topic) out.topic = String(d.topic);
        return out;
      },
      async (r: any) => {
        if (r.state === "merged") {
          toast("已有相同未结求助单在进行中，未重复建单");
        } else if (vis === "direct") {
          toast(
            r.domainMismatch
              ? "定向求助已发出（含领域差异提醒），等待对方接受或拒绝"
              : "定向求助已发出，已提醒对方接受或拒绝",
          );
        } else {
          toast(
            r.similarNeeds?.length
              ? `公开求助已登记（另有 ${r.similarNeeds.length} 条相似在办需求，建议核对是否可一起补证）`
              : "公开求助已登记，已同步到求助广场",
          );
        }
        await refresh();
      },
      vis === "direct"
        ? "定向邀请只发给指定同事（不进求助广场），对方接受后才开展讨论；结果与回执都会通知双方。"
        : "公开求助单会展示在「求助广场」并进入协作匹配，供同范围同事认领补证；普通话题讨论请用「发起议题」。",
      "提交求助",
      "可选关联议题",
    );
  }
  const reason = memo("reason", "处理依据");
  const writableCatalog = home.catalog.filter((x) => !x.archived);
  const newTask = () =>
    form(
      "新建任务",
      "create_task",
      [
        f("title", "任务名称"),
        adv(f("purpose", "任务用途", undefined, true)),
        adv(f("stage", "适用阶段（如原型、正式上线）", undefined, true)),
        pick(
          "product",
          "产品或公共经验主题域",
          writableCatalog.map(
            (x) =>
              [
                x.product,
                x.spaceKind === "commons"
                  ? `${spaceName(home, x.product)}（公共工坊）`
                  : spaceName(home, x.product),
              ] as [string, string],
          ),
          t?.product ?? writableCatalog[0]?.product ?? home.user.products[0],
        ),
        {
          ...f("release", "版本或技术栈指纹", t?.release),
          versions: Object.fromEntries(
            writableCatalog.map((x) => [x.product, x.releases]),
          ),
        },
        adv(f("channel", "渠道", undefined, true)),
        adv(f("cohort", "对象", undefined, true)),
        adv(f("metric", "口径版本", undefined, true)),
        adv(pick("group", "可见组", home.user.groups, undefined, true)),
      ],
      {},
      (d) => d,
      async (r) => jump("knowledge", undefined, "", r.id),
      "可选范围：" +
        writableCatalog
          .map(
            (x) => (x.name || x.product) + "（" + x.releases.join(" / ") + "）",
          )
          .join("，") +
        "。业务任务缺版本可填“未知”，公共经验域可填具体技术栈或“通用”。",
      undefined,
      "限定渠道、对象与可见组",
    );
  const currentSpace = home.catalog.find((x) => x.product === t?.product);
  const ask = () =>
    !task
      ? newTask()
      : form(
          "发起议题",
          "ask",
          [
            f("title", "议题标题"),
            ...(currentSpace?.spaceKind === "commons" &&
            currentSpace.subtopics?.length
              ? [
                  pick(
                    "subtopic",
                    "受控子专题（必填，防止话题散漫）",
                    currentSpace.subtopics,
                    currentSpace.subtopics[0],
                  ),
                ]
              : []),
            memo("body", "问题与已尝试的方法"),
            f("depts", "部门，逗号分隔", home.user.dept),
            multi(
              "functions",
              "涉及职能",
              fields.map((x) => [x, x]),
              false,
            ),
            multi("invite", "邀请同事，最多两位", personOptions),
            adv(pick("group", "可见组", home.user.groups, undefined, true)),
            adv(yes("important", "邀请人独立初判后再看他人猜测")),
            adv(
              f(
                "brief",
                "独立初判题面，写清核实对象和所需证据",
                undefined,
                true,
              ),
            ),
          ],
          { task },
          (d) => {
            if (d.important && !d.brief)
              throw Error("请提供不含推测的独立初判题面");
            return { ...d, depts: split(d.depts) };
          },
          async (r) =>
            r.state === "draft" ? jump("settings") : jump("topics", r.id),
          t?.title,
          "发布议题",
          "可见范围与独立初判设置",
        );
  function editDraft(d: Draft) {
    const values: Record<string, unknown> = {
      ...(d.fields || { body: d.body, topic: d.topic }),
    };
    const action = d.action || (d.topic ? "reply" : "ask");
    const isPromote = action === "propose";
    const original = String(values.body || d.body);
    const repair = isPromote && cardIssues(original).length > 0;
    // A proposal only: preserve all of the original text for the author's review.
    if (repair && values.capsule && typeof values.capsule === "object") {
      const cap = values.capsule as Record<string, unknown>;
      const sentences = original
        .split(/[\n。；;]+/)
        .map((x) => x.trim())
        .filter(Boolean);
      values.body =
        sentences.find((x) => x.length <= 340 && !/[？?]$/.test(x)) || "";
      values.capsule = {
        ...cap,
        details: [cap.details, original].filter(Boolean).join("\n"),
      };
      if (values.trigger === cap.symptom)
        values.trigger = "环境、实现或适用条件变化后复查";
    }
    const draftTask = home!.tasks.find(
      (x) => x.id === String(values.task || (d as any).task || ""),
    );
    const draftSpace = home!.catalog.find(
      (x) => x.product === (draftTask?.product || (d as any).product),
    );
    const draftSubtopics = draftSpace?.subtopics || [];
    const names: Record<string, string> = {
      title: "议题标题",
      body: isPromote ? "核心结论（只写一句，最多 340 字）" : "正文",
      source: "来源编号",
      revision: "来源版本",
      locator: "原始材料定位",
      run: "实验或事件编号",
      limits: "适用范围",
      verify: "核实方法",
      trigger: "复查条件",
      exceptions: "例外",
      counter: "反例",
      kind: "类型",
      depts: "部门",
      functions: "职能",
      aliases: "检索别名",
      refs: "依据编号",
      parents: "依赖版本",
      group: "可见组",
      invite: "邀请同事",
      restricted: "受限资料",
      important: "独立初判",
      promote: "申请推广",
      coauthors: "共同作者",
      rebuts: "反驳版本",
      mentions: "提及版本",
      origin: "原始记录",
      from: "生效时间",
      until: "失效时间",
      checkGuide: "跨版本通用核查项",
    };
    const formFields: Field[] = [];
    if (isPromote && !values.topic && !d.topic) {
      formFields.push(
        f(
          "title",
          "关联议题标题（自动建议题并送审）",
          String(values.body || d.body || "").slice(0, 80),
        ),
      );
    }
    for (const [key, v] of Object.entries(values)) {
      if (
        [
          "task",
          "topic",
          "base",
          "parent",
          "message",
          "existing",
          "auto",
          "checkAssets",
        ].includes(key)
      )
        continue;
      if (key === "attachment" && typeof v === "object" && v) {
        formFields.push(
          memo(
            "attachmentText",
            "文本附件",
            String((v as { content: string }).content || ""),
          ),
        );
        continue;
      }
      if (key === "capsule" && typeof v === "object" && v) {
        const cap = v as {
          subtopic?: string;
          stack?: string;
          symptom?: string;
          deadEnds?: string[];
          details?: string;
          methodLevel?: string;
          template?: Template;
          beforeAfter?: string;
          decontextualized?: boolean;
        };
        const shape = templateOf(cap),
          labels = templates[shape];
        formFields.push(
          draftSubtopics.length
            ? pick(
                "capsule_subtopic",
                "受控子专题",
                draftSubtopics,
                cap.subtopic || draftSubtopics[0],
              )
            : f("capsule_subtopic", "受控子专题", cap.subtopic || ""),
          f("capsule_stack", "环境/引擎指纹", cap.stack || ""),
          memo("capsule_symptom", labels[1], cap.symptom || ""),
          memo(
            "capsule_details",
            labels[2],
            cap.details || "",
            !cap.methodLevel && !cap.template,
          ),
          ...(cap.methodLevel
            ? [
                pick(
                  "capsule_methodLevel",
                  "验证程度",
                  [
                    ["practice", "实践建议"],
                    ["tested", "本人实测"],
                  ],
                  cap.methodLevel,
                ),
              ]
            : []),
          ...(shape === "troubleshooting"
            ? [
                memo(
                  "capsule_deadEnds",
                  "已排除方向，每行一项",
                  (cap.deadEnds || []).join("\n"),
                  false,
                ),
              ]
            : []),
          f(
            "capsule_beforeAfter",
            labels[3],
            cap.beforeAfter || "",
            !needsResult(shape),
          ),
          {
            ...yes("capsule_decontextualized", "已完成去项目化脱敏"),
            value: Boolean(cap.decontextualized),
          },
        );
        continue;
      }
      if (key === "checkGuide" && Array.isArray(v)) {
        formFields.push(
          memo(
            key,
            "中性核查项，每行一项，不带句号或感叹号",
            v.join("\n"),
            !v.length,
          ),
        );
        continue;
      }
      const title = names[key] || key;
      if (typeof v === "boolean")
        formFields.push({ ...yes(key, title), value: v });
      else if (Array.isArray(v))
        formFields.push(f(key, title + "，逗号分隔", v.join("，"), !v.length));
      else if (typeof v === "number")
        formFields.push({ ...f(key, title, v), type: "number" });
      else formFields.push(memo(key, title, String(v ?? "")));
    }
    if (isPromote && !(Array.isArray(values.refs) && values.refs.length)) {
      formFields.push(
        adv(
          f(
            "source",
            "技术来源标识（可选，默认自动登记为锦囊核验来源）",
            undefined,
            true,
          ),
        ),
        adv(f("locator", "复现定位（可选）", undefined, true)),
      );
    }
    if (!d.action && !d.topic) {
      ask();
      return;
    }
    form(
      isPromote ? "核对并提交锦囊" : "继续编辑私有草稿",
      isPromote ? "promote_draft" : action,
      formFields,
      isPromote ? { id: d.id, draftRevision: d.revision ?? 1 } : {},
      (data) => {
        const payload: Payload = isPromote ? {} : { ...values };
        const hasCapsule = Boolean(
          values.capsule && typeof values.capsule === "object",
        );
        const nextCapsule: Payload = hasCapsule
          ? { ...(values.capsule as Payload) }
          : {};
        for (const [key, v] of Object.entries(data)) {
          if (key === "attachmentText")
            payload.attachment = {
              ...(values.attachment as Payload),
              content: v,
            };
          else if (key === "checkGuide")
            payload.checkGuide = String(v || "")
              .split(/\r?\n/)
              .map((x) => x.trim())
              .filter(Boolean);
          else if (key.startsWith("capsule_")) {
            const sub = key.slice("capsule_".length);
            if (sub === "deadEnds")
              nextCapsule.deadEnds = String(v || "")
                .split(/\r?\n/)
                .map((x) => x.trim())
                .filter(Boolean);
            else if (sub === "details" && !v) delete nextCapsule.details;
            else if (sub === "decontextualized")
              nextCapsule.decontextualized = Boolean(v);
            else if (sub === "beforeAfter") {
              if (String(v || "").trim())
                nextCapsule.beforeAfter = String(v).trim();
              else delete nextCapsule.beforeAfter;
            } else nextCapsule[sub] = String(v || "").trim();
          } else if (isPromote && (v === "" || v === undefined)) {
            continue;
          } else payload[key] = Array.isArray(values[key]) ? split(v) : v;
        }
        if (hasCapsule) payload.capsule = nextCapsule;
        if (!isPromote && action === "reply" && !payload.kind)
          payload.kind = "answer";
        return payload;
      },
      undefined,
      isPromote
        ? (repair && values.capsule
            ? "原文已保留在详细说明中。请核对建议的单句结论、适用范围和复查条件。"
            : "") +
            "轻量空间符合条件时立即公开为个人分享，其他提案进入复核。确认脱敏后再提交。"
        : "已移除受限字段。请先核对原任务、内容和适用范围。",
      undefined,
      undefined,
      undefined,
      d,
    );
  }
  function addSource() {
    form(
      "登记原始证据",
      "supplement",
      [
        f("source", "来源编号"),
        f("revision", "来源版本", "1"),
        f("locator", "原始材料定位"),
        f("run", "实验或事件编号"),
        memo("body", "可核实的原文或观察"),
        pick("origin", "若为转载，选择原始记录", refs, undefined, true),
        yes("restricted", "仅限受控环境"),
      ],
      { task, group: topic?.group, topic: topic?.id },
      (d) => d,
      async (r) => (r.state === "draft" ? jump("settings") : refresh()),
      "登记到当前任务，并在本议题补证。仅提交获准分享的最小片段。",
    );
  }
  const reply = () =>
    form(
      "补充讨论",
      "reply",
      [
        pick(
          "kind",
          "回复类型",
          [
            ["initial", "独立初判"],
            ["answer", "回答"],
            ["counter", "反例"],
            ["question", "追问"],
            ["guess", "待核实推测"],
          ],
          topic?.blind ? "initial" : "answer",
        ),
        memo("body", "回复内容"),
        multi("refs", "关联依据", refs),
        memo("attachmentText", "文本附件", undefined, true),
      ],
      { topic: topic?.id },
      ({ attachmentText, ...d }) => ({
        ...d,
        ...(attachmentText
          ? { attachment: { name: "材料.txt", content: attachmentText } }
          : {}),
      }),
    );
  function propose(base?: ReviewItem) {
    const localDate = (n?: number) =>
      n
        ? new Date(n - new Date(n).getTimezoneOffset() * 60000)
            .toISOString()
            .slice(0, 16)
        : undefined;
    const material: [string, string][] =
      base?.sources?.map((x) => [x.id, sourceName(x)]) || refs;
    const knownClaims = [
      ...found.map((x) => x.id),
      ...(review?.items.filter((x) => x.state === "active").map((x) => x.id) ||
        []),
    ].slice(0, 3);
    const versionHint = knownClaims.length
      ? "可选填完整编号，如 " + knownClaims.join("、")
      : "可选填已签认的完整版本编号（WB-K-…）";
    const targetSpace = home!.catalog.find(
      (x) => x.product === (base?.product || t?.product),
    );
    const isCommonsSpace = targetSpace?.spaceKind === "commons";
    const requireCapsule =
      isCommonsSpace && targetSpace?.requireCapsule !== false;
    const allowedKindList =
      isCommonsSpace && targetSpace?.allowedKinds?.length
        ? targetSpace.allowedKinds
        : [
            "fact",
            "method",
            "lesson",
            "case",
            "policy",
            "cause",
            "recommendation",
            "summary",
          ];
    form(
      requireCapsule ? "提交公共经验排障锦囊" : "提交单项主张",
      "propose",
      [
        pick(
          "domain",
          "独立核验方向",
          [
            ["general", "核对原始来源"],
            ["repair", "技术修复"],
            ["metric", "固定指标复算"],
          ],
          requireCapsule ? "repair" : "general",
          true,
        ),
        pick(
          "kind",
          "类型",
          allowedKindList.map((k) => [k, label(k)] as [string, string]),
          base?.kind || allowedKindList[0],
        ),
        ...(requireCapsule
          ? [
              pick(
                "capSubtopic",
                "受控子专题（必填）",
                targetSpace?.subtopics || [],
                base?.capsule?.subtopic ||
                  topic?.subtopic ||
                  targetSpace?.subtopics?.[0],
              ),
              f(
                "capStack",
                "精确环境/引擎指纹（如 Unity 2022.3 · WebGL · iOS 18）",
                base?.capsule?.stack || t?.release,
              ),
              memo(
                "capSymptom",
                "可复现故障现象或瓶颈症状",
                base?.capsule?.symptom,
              ),
              f(
                "capDeadEnds",
                "已排除的错误方向/失败尝试，逗号分隔（至少 1 项）",
                base?.capsule?.deadEnds?.join("，"),
              ),
              f(
                "capBeforeAfter",
                "修复前后量化或可观察对比（选填）",
                base?.capsule?.beforeAfter,
                true,
              ),
              f(
                "checkGuide",
                "中性验证核查步骤，逗号分隔（不含结论，至少 1 项）",
              ),
              {
                ...yes(
                  "capDecontextualized",
                  "确认已完成去项目化脱敏（无私有项目名、无本机路径与密钥）",
                ),
                value: true,
              },
            ]
          : []),
        memo("body", "一句话结论", base?.body),
        memo("limits", "适用范围与限制", base?.limits),
        memo("verify", "核实方法", base?.verify),
        f("trigger", "何时复查", base?.trigger),
        multi("refs", "原始依据", material, false, base?.refs),
        adv(memo("counter", "已知反例", base?.counter, true)),
        adv(
          pick(
            "knowledgeUse",
            "用途约束",
            [
              ["snapshot", "时点事实"],
              ["method", "查询方法"],
              ["rule", "判断规则"],
            ],
            base?.knowledgeUse,
            true,
          ),
        ),
        adv({
          key: "observedAt",
          type: "date",
          label: "时点事实的观测时间（同时填写生效和失效时间）",
          value: localDate(base?.observedAt),
          optional: true,
        }),
        adv(
          pick(
            "scopeLevel",
            "规则适用层级",
            [
              ["personal", "个人"],
              ["task", "仅本任务"],
              ["project", "项目"],
              ["company", "公司制度"],
            ],
            base?.scopeLevel,
            true,
          ),
        ),
        adv(f("stage", "规则适用阶段（与任务阶段一致）", base?.stage, true)),
        adv(
          f("exceptions", "例外条件或无已知例外的依据", base?.exceptions, true),
        ),
        adv(
          multi(
            "coauthors",
            "其他撰写人",
            personOptions,
            true,
            base?.authors.filter((k) => k !== home!.user.id),
          ),
        ),
        adv({
          ...f(
            "parents",
            "依赖的结论版本，逗号分隔",
            base?.parents?.join("，"),
            true,
          ),
          hint: versionHint,
        }),
        adv(
          f(
            "mentions",
            "仅提及的版本，逗号分隔",
            base?.mentions?.join("，"),
            true,
          ),
        ),
        adv(
          f("rebuts", "反驳的版本，逗号分隔", base?.rebuts?.join("，"), true),
        ),
        adv({
          ...yes("promote", "申请推广，另请原始来源责任人确认分享范围"),
          value: base?.promote,
        }),
        adv(
          f("aliases", "检索别名，逗号分隔", base?.aliases?.join("，"), true),
        ),
        adv({
          key: "from",
          type: "date",
          value: localDate(base?.from),
          label: "生效时间",
          optional: true,
        }),
        adv({
          key: "until",
          type: "date",
          value: localDate(base?.until),
          label: "失效时间",
          optional: true,
        }),
      ],
      {
        task: base?.task && base.owner === home!.user.id ? base.task : task,
        topic: base?.topic || topic?.id,
        base: base?.reviewedBy ? base.id : undefined,
      },
      (d) => {
        const {
          capSubtopic,
          capStack,
          capSymptom,
          capDeadEnds,
          capBeforeAfter,
          capDecontextualized,
          checkGuide,
          ...rest
        } = d;
        return {
          ...rest,
          parents: split(d.parents),
          mentions: split(d.mentions),
          rebuts: split(d.rebuts),
          aliases: split(d.aliases),
          ...(requireCapsule
            ? {
                capsule: {
                  subtopic: String(capSubtopic || ""),
                  stack: String(capStack || ""),
                  symptom: String(capSymptom || ""),
                  deadEnds: split(capDeadEnds),
                  ...(capBeforeAfter
                    ? { beforeAfter: String(capBeforeAfter) }
                    : {}),
                  decontextualized: Boolean(capDecontextualized),
                },
                checkGuide: split(checkGuide),
              }
            : {}),
        };
      },
      async () => jump("review"),
      "每项观察、因果判断和建议单独审核。",
      undefined,
      "反例、关联版本与有效期",
    );
  }
  function decide(x: ReviewItem, decision: string, title: string) {
    form(
      title,
      "review",
      [
        reason,
        ...(["approve", "resume"].includes(decision)
          ? [
              {
                ...f("neutralTitle", "中性题名，不含结论", x.neutralTitle),
                hint: "写清环境、对象与现象（如「Windows 桌面端启动 Hook 找不到 Node」），不要写结论，也不要写「踩坑第 3 条」",
              },
              f("scenario", "适用场景", x.scenario),
            ]
          : []),
        ...(decision === "deprecate"
          ? [
              {
                ...f(
                  "replacementSeries",
                  "替代系列编号（WB-K-…）",
                  undefined,
                  true,
                ),
                hint: "选填：指向已生效的跨范围替代系列，旧页将展示手动入口而不自动跳转",
              },
            ]
          : []),
        {
          key: "minutes",
          label: "实际审核分钟",
          type: "number",
          optional: true,
        },
      ],
      { id: x.id, decision },
      (d) => d,
      undefined,
      decision === "redact"
        ? "高危合规操作：将不可逆物理擦除该版本的正文、适用范围、核实步骤、反例、题名与验证资产，仅保留编号与追溯链供受影响任务核查。"
        : x.body,
      title,
      undefined,
      ["reject", "withdraw", "deprecate", "redact", "cancel"].includes(
        decision,
      ),
    );
  }
  function challenge(id: string) {
    const isLight =
      ((t && home?.config?.productShareModes?.[t.product]) ||
        home?.config?.shareMode) === "light";
    form(
      isLight ? "标记过时 / 补充反例" : "提出反例",
      "challenge",
      isLight
        ? [
            memo(
              "reason",
              "哪里过时或有反例（如：步骤 2 表名已变更、某版本行为不同）",
            ),
            adv(f("locator", "原记录中的矛盾位置", undefined, true)),
            adv(f("ref", "独立材料编号", undefined, true)),
            adv(yes("reproduced", "我是指定验证人，已在相同版本独立复现")),
          ]
        : [
            reason,
            f("locator", "原记录中的矛盾位置", undefined, true),
            f("ref", "独立材料编号", undefined, true),
            yes("reproduced", "我是指定验证人，已在相同版本独立复现"),
          ],
      { id },
      (d) => d,
      undefined,
      isLight
        ? "提交后会在卡片上立即挂出过时/异议警示并通知原作者核实更新。"
        : undefined,
      isLight ? "提交标记" : undefined,
      isLight ? "补充原记录定位或验证人独立复现信息" : undefined,
    );
  }
  // 详情是唯一权威：凭证与详情不一致（含严格模式口径冲突）时不再展示成功卡，
  // 由调用方决定撤下卡片并给出原因。
  async function showCheckout(
    item: Extract<Checkout, { can_cite: true }>,
    turn: number,
  ): Promise<{ shown: true } | { shown: false; reason?: string }> {
    const pv = await read("inspect_knowledge", {
      id: item.card.id,
      task,
      issue: item.issue_id,
    });
    if (turn !== seq.current) return { shown: false };
    if (!matchesCheckout(item, pv))
      return {
        shown: false,
        reason: pv.issueError || "取用凭证与当前版本或任务不匹配，请重新核验。",
      };
    setPageView(pv);
    setCheckout(item);
    return { shown: true };
  }
  const take = (id: string) =>
    doWrite(async (api) => {
      const hit = found.find((x) => x.id === id);
      if (!claimRef && (!currentSearch() || !hit)) return;
      const turn = ++seq.current;
      setCheckout(undefined);
      setView(undefined);
      const crossCommons =
        Boolean(
          hit?.spaceKind === "commons" ||
          (pageView?.spaceKind === "commons" && pageView.id === id),
        ) && t?.spaceKind !== "commons";
      const item = await api("checkout_knowledge", {
        task,
        id,
        ...(hit && scope?.source === "task" && scope.query.trim()
          ? { query: scope.query.trim() }
          : {}),
        ...(crossCommons ? { includeCommons: true } : {}),
      });
      if (turn !== seq.current) return;
      if (!item.can_cite) {
        setCheckout(item);
        return;
      }
      if (item.card.id !== id)
        throw Error("取用凭证与请求版本不匹配，请重新核验。");
      const shown = await showCheckout(item, turn);
      if (shown.shown) toast("核验成功，可登记引用");
      else if (shown.reason) {
        setCheckout(undefined);
        setPageView(undefined);
        fail(shown.reason);
      }
    });
  const checkoutArgs = (id: string) => {
    const current = route();
    if (
      activeIssue.current !== id ||
      currentTask.current !== task ||
      current.page !== "knowledge" ||
      current.claimRef?.series !== claimRef?.series ||
      current.claimRef?.rev !== claimRef?.rev
    )
      throw Error("当前版本或任务已变更，请重新核验取用。");
    return { id, task };
  };
  const bind = (r: string) =>
    form(
      "关联交付物",
      "bind_artifact",
      [f("artifact", "报告编号或 HTTPS 链接"), f("version", "产物版本", "v1")],
      { id: r, task },
      (d) => ({ ...d, ...checkoutArgs(r) }),
      async () => jump("impact"),
      "提交时将再次核实版本与权限。",
    );
  const showTopic = (x: Topic) => {
    const roleTone = avatarTone(whoRole(x.owner));
    return (
      <button
        className="row topic"
        key={x.id}
        onClick={() => navTo("topics", x.id)}
      >
        <span
          className={
            "avatar " +
            (x.important ? "gold" : x.state === "resolved" ? "sage" : roleTone)
          }
        >
          {who(x.owner).slice(-1)}
        </span>
        <span className="flex">
          <strong>{topicName(x.title)}</strong>
          <span className="meta">
            {who(x.owner)} <i /> {spaceName(home, x.product)} · {x.release}{" "}
            <i /> {x.functions.join(" / ")}
          </span>
        </span>
        <State v={x.state} />
        <ChevronRight size={15} />
      </button>
    );
  };
  const acceptDirectInvite = (x: Notice) =>
    doWrite(async (api, reserve) => {
      if (!x.need || !x.product) return;

      const takeRequest = reserve("take_part");
      const rel = x.release || "通用";
      const existing = (home?.tasks || []).find(
        (t) => !t.workState && t.product === x.product && t.release === rel,
      );
      let taskId: string | undefined = existing?.id;
      let created = false;
      if (!taskId) {
        const nt = (await api(
          "create_task",
          {
            product: x.product,
            release: rel,
            title: `承接：${topicName(x.summary)}`.slice(0, 40),
          },
          { request: reserve("create_task") },
        )) as { id: string };
        taskId = nt.id;
        created = true;
      }
      await api(
        "take_part",
        {
          task: taskId,
          id: x.need,
          round: x.round,
          conditionRevision: x.conditionRevision,
          claimRevision: x.claimRevision,
          action: "start",
          role: "事实核对",
          reason: "本人在网页接受定向求助",
        },
        { request: takeRequest },
      );
      toast(created ? "已新建承接任务并接受求助" : "已接受定向求助");
      await refresh();
    });
  const inboxItem = (x: Notice) =>
    renderInboxItem(x, {
      home: home!,
      navTo,
      acceptDirectInvite,
      form,
      toast,
      refresh,
      doIt,
      doWrite,
    });
  const runSearch = (query: string) => {
    if (knowledgeTopicRef.current) {
      knowledgeTopicRef.current = null;
      setKnowledgeTopic(null);
    }
    if (page === "knowledge") clearLocalTopic();
    doIt(() =>
      jump(
        page === "topics" ? "topics" : "knowledge",
        undefined,
        query,
        task,
        filters,
      ),
    );
  };
  const releaseOptions = Array.from(
    new Set(
      home.catalog
        .filter(
          (x) =>
            !t?.product ||
            x.product === t.product ||
            filters.products?.includes(x.product),
        )
        .flatMap((x) => x.releases),
    ),
  );
  const subtopicOptions = Array.from(
    new Set(
      home.catalog
        .filter(
          (x) =>
            x.spaceKind === "commons" &&
            (!filters.products?.length ||
              filters.products.includes(x.product)) &&
            (t?.spaceKind !== "commons" || x.product === t.product),
        )
        .flatMap((x) => x.subtopics || []),
    ),
  );
  const isActiveLight =
    ((t && home.config?.productShareModes?.[t.product]) ||
      home.config?.shareMode) === "light";
  const filterSpecs: [string, string, [string, string][], boolean?][] = [
    ["releases", "全部版本", releaseOptions.map((v) => [v, v])],
    ...(subtopicOptions.length
      ? ([
          ["subtopic", "全部子专题", subtopicOptions.map((v) => [v, v]), true],
        ] as [string, string, [string, string][], boolean?][])
      : []),
    ...(page === "knowledge"
      ? ([
          [
            "status",
            "全部状态",
            [
              ["active", isActiveLight ? "全部可用" : "现行可用"],
              ...(isActiveLight
                ? ([["shared", "仅看个人分享"]] as [string, string][])
                : []),
              ["disputed", "存在过时/异议"],
              ["blocked", "已阻断/暂停/撤回"],
              ["superseded", "已被替代"],
              ["withdrawn", "已撤回"],
            ],
            true,
          ],
          [
            "kinds",
            "全部类型",
            [
              "lesson",
              "method",
              "case",
              "fact",
              "policy",
              "cause",
              "recommendation",
              "summary",
            ].map((k) => [k, label(k)]),
          ],
        ] as [string, string, [string, string][], boolean?][])
      : []),
    ...(page === "topics"
      ? ([
          [
            "status",
            "全部状态",
            [
              ["open", "开放议题"],
              ["resolved", "已解决"],
              ["archived", "已归档"],
            ],
            true,
          ],
        ] as [string, string, [string, string][], boolean?][])
      : []),
    [
      "products",
      "全部产品",
      home.user.products.map((v) => [v, spaceName(home, v)]),
    ],
    [
      "depts",
      "全部部门",
      Array.from(new Set(home.topics.flatMap((o) => o.depts))).map((v) => [
        v,
        v,
      ]),
    ],
    ["functions", "全部职能", fields.map((v) => [v, v])],
  ];
  const activeFilterCount = Object.values(filters).reduce(
    (sum, xs) => sum + (Array.isArray(xs) ? xs.length : 0),
    0,
  );
  const includeCommonsActive = Boolean(filters.includeCommons?.includes("1"));
  const listFilters = (
    <div className="filters">
      <span className="filter-icon" title="筛选条件" aria-hidden="true">
        <Filter size={15} />
      </span>
      {page === "knowledge" && t?.spaceKind !== "commons" && (
        <button
          type="button"
          data-testid="toggle-include-commons"
          className={includeCommonsActive ? "filter-active" : undefined}
          aria-pressed={includeCommonsActive}
          onClick={() => {
            const fs = {
              ...filters,
              includeCommons: includeCommonsActive ? [] : ["1"],
            };
            doIt(() => jump(page, undefined, q, task, fs));
          }}
        >
          {includeCommonsActive ? "✓ 已联查公共工坊" : "联查公共工坊"}
        </button>
      )}
      {filterSpecs.map(([k, title, opts, single]) => {
        const current = (filters[k] as string[] | undefined) || [];
        const selLabel =
          !single && current.length > 0
            ? `${title}（已选 ${current.length}）`
            : title;
        return (
          <select
            key={k}
            aria-label={title}
            title={selLabel}
            className={current.length > 0 ? "filter-active" : undefined}
            value={single ? current[0] || "" : ""}
            onChange={(e) => {
              const v = e.target.value;
              const nextArr = single
                ? v
                  ? [v]
                  : []
                : v
                  ? current.includes(v)
                    ? current.filter((x) => x !== v)
                    : [...current, v]
                  : [];
              const autoIncludeCommons =
                page === "knowledge" &&
                t?.spaceKind !== "commons" &&
                ((k === "subtopic" && nextArr.length > 0) ||
                  (k === "products" &&
                    nextArr.some(
                      (pid) =>
                        home.catalog.find((x) => x.product === pid)
                          ?.spaceKind === "commons",
                    )));
              const fs = {
                ...filters,
                [k]: nextArr,
                ...(autoIncludeCommons ? { includeCommons: ["1"] } : {}),
              };
              doIt(() => jump(page, undefined, q, task, fs));
            }}
          >
            <option value="">{selLabel}</option>
            {opts.map(([val, text]) => (
              <option key={val} value={val}>
                {!single && current.includes(val) ? "✓ " + text : text}
              </option>
            ))}
          </select>
        );
      })}

      {activeFilterCount > 0 && (
        <button
          type="button"
          className="link filter-clear"
          title="清空全部筛选条件"
          onClick={() => doIt(() => jump(page, undefined, q, task, {}))}
        >
          清空筛选
        </button>
      )}
      {Object.entries(filters).flatMap(([k, values]) =>
        (values as string[]).map((v) => {
          const text = k === "kinds" || k === "status" ? label(v) : v;
          return (
            <button
              key={k + v}
              type="button"
              className="filter-tag"
              aria-label={"移除筛选 " + text}
              title={"点击移除「" + text + "」"}
              onClick={() =>
                doIt(() =>
                  jump(page, undefined, q, task, {
                    ...filters,
                    [k]: (values as string[]).filter((x: string) => x !== v),
                  }),
                )
              }
            >
              {text}
              <X size={13} />
            </button>
          );
        }),
      )}
    </div>
  );
  const mainSearch = (
    <form
      className="search"
      onSubmit={(e) => {
        e.preventDefault();
        runSearch(q);
      }}
    >
      <Search size={20} aria-hidden="true" />
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        aria-label="搜索"
        placeholder={
          page === "topics"
            ? "搜索议题"
            : knowledgeSource === "commons"
              ? "搜索公共经验，留空看最新"
              : "搜索经验"
        }
      />
      {q && (
        <button
          type="button"
          className="icon search-clear"
          aria-label="清空搜索"
          title="清空搜索"
          onClick={() => {
            setQ("");
            runSearch("");
          }}
        >
          <X size={15} />
        </button>
      )}
      <button className="primary">搜索</button>
    </form>
  );

  const quickShare = () => {
    if (!task) {
      toast("请先在右上角选择或新建当前任务");
      return;
    }
    const prod = t?.product;
    const prodMode = prod
      ? home.config?.productShareModes?.[prod] || home.config?.shareMode
      : home.config?.shareMode;
    const isLight = prodMode === "light";
    const spaceMeta = home.spaces?.find((sp) => sp.id === prod);
    const allowedKinds = spaceMeta?.allowedKinds?.length
      ? spaceMeta.allowedKinds.filter((k) => k !== "policy")
      : ["lesson", "method", "case", "fact"];
    const shapes = (spaceMeta?.templates ?? templateIds).filter(
      (t) => t !== "method" || allowedKinds.includes("method"),
    );
    const links = (home.spaces ?? []).filter(
      (x) => x.openToAll && x.id !== prod && x.canWrite && !x.archived,
    );
    const defaultKind = allowedKinds.includes("lesson")
      ? "lesson"
      : allowedKinds.includes("method")
        ? "method"
        : allowedKinds[0] || "lesson";
    form(
      isLight ? "分享跨部门流程 / 口径经验" : "快速提交经验提案",
      "quick_share",
      [
        spaceMeta?.spaceKind === "commons"
          ? pick(
              "template",
              "锦囊类型",
              shapes.map((t) => [t, templates[t][0]] as [string, string]),
              shapes.includes("method") ? "method" : shapes[0],
            )
          : pick(
              "kind",
              "经验类型",
              allowedKinds.map((k) => [k, label(k)] as [string, string]),
              defaultKind,
            ),
        {
          ...memo("body", "核心经验"),
          hint: "只写一句可核实的结论，步骤另填。",
        },
        {
          ...memo("limits", "适用边界"),
          hint: "适用哪些版本和场景？哪些情况不能照用？",
        },
        {
          ...memo("verify", "核实步骤"),
          hint: "别人可以怎样操作、观察或复算？",
        },
        ...(spaceMeta?.spaceKind === "commons"
          ? [
              pick("subtopic", "锦囊子专题", spaceMeta.subtopics || []),
              f("stack", "环境或版本", "通用"),
              ...(links.length
                ? [
                    adv(
                      multi(
                        "relatedSpaces",
                        "关联公共主题域（最多 4 个，关联严格域需复核）",
                        links.map((x) => [x.id, x.name]),
                      ),
                    ),
                  ]
                : []),
              memo("symptom", "场景或复现症状"),
              memo("details", "详细说明与操作步骤"),
              {
                ...f("deadEnds", "排除方向", undefined, true),
                hint: "排障时必填，方法技巧可留空。",
              },
              f("beforeAfter", "实测前后对比（选填）", undefined, true),
              {
                ...f("guide", "核查项"),
                hint: "填写一个核查动作，不含结论、句号或感叹号。",
              },
              yes("clean", "已移除项目、人员、密钥、内部地址与业务明细"),
            ]
          : []),
        adv(memo("counter", "已知坑点 / 反例（选填）", undefined, true)),
        adv(f("exceptions", "例外条件（选填）", undefined, true)),
        adv(
          f(
            "trigger",
            "何时需要复查更新（选填）",
            "流程或版本变更时复查",
            true,
          ),
        ),
      ],
      { task },
      (d) => {
        if (spaceMeta?.spaceKind !== "commons") return d;
        const {
          template,
          relatedSpaces,
          subtopic,
          stack,
          symptom,
          details,
          deadEnds,
          beforeAfter,
          guide,
          clean,
          ...card
        } = d;
        if (!clean) throw Error("请先确认已脱敏");
        const kind =
          template === "method"
            ? "method"
            : template === "experiment" && allowedKinds.includes("case")
              ? "case"
              : defaultKind;
        return {
          ...card,
          kind,
          checkGuide: [guide],
          capsule: {
            template,
            ...(Array.isArray(relatedSpaces) && relatedSpaces.length
              ? { relatedSpaces }
              : {}),
            subtopic,
            stack,
            symptom,
            details,
            deadEnds: deadEnds ? [deadEnds] : [],
            ...(beforeAfter ? { beforeAfter } : {}),
            ...(template === "method"
              ? { methodLevel: beforeAfter ? "tested" : "practice" }
              : {}),
            decontextualized: true,
          },
        };
      },
      async () => {
        await jump("knowledge", undefined, q, task, filters);
      },
      isLight
        ? "提交后，同事和 Agent 可立即查看这条个人分享。请先删去密钥、本机路径和个人明细。"
        : "提交后将自动登记依据与议题并进入经验审核，经另一位复核人确认后正式生效。",
      isLight ? "确认脱敏并立即分享" : "提交复核",
      spaceMeta?.spaceKind === "commons"
        ? "关联主题域、反例与复查条件"
        : "补充反例、例外条件与复查触发",
    );
  };
  const switchKnowledgeSource = (next: "task" | "commons" | "favorites") => {
    knowledgeTopicRef.current = null;
    setKnowledgeTopic(null);
    clearLocalTopic();
    knowledgeSourceRef.current = next;
    setKnowledgeSourceState(next);
    knowledgeTaskPinRef.current = next === "task" ? task : "";
    doIt(() =>
      next === "favorites"
        ? jump("knowledge", undefined, "", task, {})
        : jump(
            "knowledge",
            undefined,
            q,
            task,
            next === "commons" ? {} : filters,
          ),
    );
  };
  const openTopicKnowledge = (t: Thread) => {
    if (t.blind) return toast("请先完成独立初判。", "warn");
    const source =
      (home.catalog.find((x) => x.product === t.product)?.spaceKind ??
        t.spaceKind) === "commons"
        ? "commons"
        : "task";
    const item = {
      id: t.id,
      title: topicName(t.title),
      product: t.product,
      release: t.release,
    };
    // 定向讨论只在原账号本地历史恢复；公开议题才把标识写进可分享链接。
    const shareable = t.visibility !== "direct";
    knowledgeTopicRef.current = item;
    setKnowledgeTopic(item);
    knowledgeTopicShareableRef.current = shareable;
    knowledgeTopicRequestRef.current = null;
    knowledgeSourceRef.current = source;
    setKnowledgeSourceState(source);
    knowledgeTaskPinRef.current = source === "task" ? task : "";
    saveLocalTopic(
      shareable ? null : { uid: session.identity?.uid || "", ...item },
    );
    doIt(() => jump("knowledge", undefined, "", task, {}));
  };
  const clearKnowledgeTopic = () => {
    knowledgeTopicRef.current = null;
    setKnowledgeTopic(null);
    clearLocalTopic();
    doIt(() => jump("knowledge", undefined, q, task, {}));
  };
  const resetKnowledgeList = () => {
    knowledgeTopicRef.current = null;
    setKnowledgeTopic(null);
    clearLocalTopic();
    knowledgeTaskPinRef.current = "";
    knowledgeSourceRef.current = "task";
    setKnowledgeSourceState("task");
    setQ("");
    doIt(() => jump("knowledge", undefined, "", task, {}));
  };
  const selectTask = (k: string) => {
    if (page === "knowledge" && !claimRef) {
      knowledgeTaskPinRef.current = k;
      const next = knowledgeListHash({
        source: knowledgeSourceRef.current,
        topic: knowledgeTopicRef.current,
        topicShareable: knowledgeTopicShareableRef.current,
        task: k,
        q: "",
        filters: {},
      });
      if (location.hash !== next) history.replaceState(history.state, "", next);
      doIt(() => jump("knowledge", undefined, "", k, {}, false, undefined));
      return;
    }
    doIt(() => jump(page, undefined, "", k, {}, false, claimRef));
  };
  const backToKnowledgeList = () => {
    const state = history.state as {
      wbReturnHash?: unknown;
      wbDepth?: unknown;
    } | null;
    // 有站内列表历史时回到原条目（由 popstate 恢复条件），深链则保留默认安全返回。
    if (
      page === "knowledge" &&
      claimRef &&
      state &&
      typeof state.wbReturnHash === "string" &&
      state.wbReturnHash.startsWith("#knowledge") &&
      typeof state.wbDepth === "number" &&
      state.wbDepth > 0
    ) {
      history.go(-state.wbDepth);
      return;
    }
    doIt(() => jump("knowledge", undefined, "", task, {}, true, undefined));
  };
  // 从「看看谁也在问」进入已有议题/求助：记下原查询地址与层级，供目标页「返回原查询」。
  const openGapItem = (item: {
    kind: "need" | "topic";
    id: string;
    topicId?: string;
  }) => {
    const topicId = item.kind === "topic" ? item.topicId || item.id : "";
    const next = topicId
      ? "#topics?topic=" + encodeURIComponent(topicId)
      : "#plaza?need=" + encodeURIComponent(item.id);
    const returnHash = knowledgeListHash({
      source: knowledgeSourceRef.current,
      topic: knowledgeTopicRef.current,
      topicShareable: knowledgeTopicShareableRef.current,
      task,
      q: scope?.query ?? "",
      filters,
    });
    history.pushState({ wbReturnHash: returnHash, wbDepth: 1 }, "", next);
    if (topicId) doIt(() => jump("topics", topicId, "", task, {}, false));
    else doIt(() => jump("plaza", undefined, "", task, {}, false));
  };
  const loadMoreCommons = async () => {
    const cursor = commonsCursorRef.current;
    if (
      !cursor ||
      cursor !== commonsNextCursor ||
      scope?.source !== "commons" ||
      !currentSearch()
    )
      return;
    // 先占用游标，避免重复点击。取用卡片有独立的顺序，不能打断同范围续页。
    commonsCursorRef.current = null;
    setPaging(true);
    setSearchError("");
    try {
      const res = await read("search_commons", {
        ...commonsParams(scope, home),
        cursor,
      });
      if (!currentSearch()) return;
      const merged = commonsRows(Array.isArray(res) ? res : res.items, found);
      const next =
        !Array.isArray(res) && "nextCursor" in res ? res.nextCursor : null;
      results(merged);
      commonsCursorRef.current = next === cursor ? null : next;
      setCommonsNextCursor(commonsCursorRef.current);
    } catch (error) {
      if (!currentSearch()) return;
      commonsCursorRef.current = cursor;
      if ((error as { status?: number }).status === 401) errorOut(error);
      else setSearchError(error instanceof Error ? error.message : "连接中断");
    } finally {
      if (currentSearch()) setPaging(false);
    }
  };

  const desk = {
    home,
    q,
    filters,
    knowledgeSource,
    switchKnowledgeSource,
    knowledgeTopic,
    openTopicKnowledge,
    clearKnowledgeTopic,
    knowledgeNotice,
    resetKnowledgeList,
    backToKnowledgeList,
    selectTask,
    commonsNextCursor,
    loadMoreCommons,
    currentSearch,
    searchError,
    searchFailed,
    searchTruncated,
    committedQuery: currentSearch() ? scope!.query : "",
    openGapItem,
    retrySearch: () => {
      if (!scope || scope !== activeSearch.current) return;
      if (commonsNextCursor) void loadMoreCommons();
      else
        doIt(() =>
          load("knowledge", scope.task, undefined, scope.query, scope.filters),
        );
    },
    webOnly,
    copyText,
    page,
    task,
    taskQuery,
    setTaskQuery,
    t,
    navTo,
    notices,
    personOptions,
    fields,
    refs,
    mainSearch,
    listFilters,
    newTask,
    ask,
    openNeedForm,
    quickShare,
    form,
    doIt,
    doWrite,
    retryLast,
    retryLabel,
    retryHint,
    refresh,
    addSource,
    reply,
    propose,
    decide,
    challenge,
    take,
    bind,
    checkoutArgs,
    read,
    setView,
    clearCheckout,
    claimRef,
    pageView,
    openClaim,
    openAuditArchive,
    toast,
    toasts,
    dismissToast,
    theme,
    toggleTheme,
    fail,
    card,
    found,
    searchHint,
    rows,
    topic,
    panel,
    setPanel,
    showTopic,
    inboxItem,
    who,
    reason,
    editDraft,
    jump,
    pageFocus,
    pageTab,
    view,
    show,
    session,
    modal,
    error,
    isUnprovisioned: isUnprovisionedAuthError(error),
    isAuthError:
      (errorStatus === 401 || error === "请登录") &&
      !isUnprovisionedAuthError(error),
    recoverAuth,
    loginUrl: loginHref,
    msg,
    drawer,
    name,
    dialog,
    review,
    impact,
    collab,
    reviewData,
    map,
    mapDim,
    setMapDim,
    agents,
    plaza,
    checking,
    recheck,
    retry: () => retryCheck.current(),
    loading: loading || paging,
    topicTotal,
    topicPage,
    topicNextCursor,
    topicSort,
    changeTopicPage,
    changeTopicSort,
    coopFocusNeed,
    openCoopNeed,
  };
  return { desk, loginPage: null };
}
export type Desk = NonNullable<ReturnType<typeof useDesk>["desk"]>;
// showModal 的顶层隔离也覆盖已打开的原生弹层（含手动授权），保留其 DOM 与输入。
function RecheckBarrier({
  failed,
  invalid,
  editing,
  retry,
}: {
  failed: boolean;
  invalid: boolean;
  editing: boolean;
  retry: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  React.useLayoutEffect(() => {
    const barrier = ref.current!;
    barrier.showModal();
    return () => barrier.close();
  }, []);
  React.useLayoutEffect(() => {
    ref.current?.querySelector("button")?.focus();
  }, [failed, invalid]);
  return (
    <dialog
      ref={ref}
      className="recheck-bar"
      aria-label="核验权限"
      closedby="none"
      onCancel={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape") event.preventDefault();
      }}
    >
      <span
        role="status"
        style={{ display: "block", marginBottom: failed || invalid ? 10 : 0 }}
      >
        {invalid
          ? "身份、权限或记录已变化，已关闭原内容。"
          : failed
            ? editing
              ? "暂时无法核验。输入仍在，重新核验后可继续编辑或复制。"
              : "暂时无法核验，请重试。"
            : "正在重新核验权限与最新状态…"}
      </span>
      {failed && <button onClick={retry}>重新核验</button>}
      {invalid && <button onClick={() => location.reload()}>刷新页面</button>}
    </dialog>
  );
}

function NavigationDrawer({
  checking,
  close,
  children,
}: {
  checking: boolean;
  close: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  React.useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    const wide = window.matchMedia("(min-width: 761px)");
    const resize = () => {
      if (wide.matches) close();
    };
    wide.addEventListener("change", resize);
    return () => wide.removeEventListener("change", resize);
  }, [close]);
  return (
    <dialog
      ref={ref}
      inert={checking}
      className="navigationDrawer"
      aria-label="导航菜单"
      onCancel={(event) => {
        event.preventDefault();
        if (!checking) close();
      }}
      onClick={(event) => {
        if (!checking && event.target === event.currentTarget) close();
      }}
    >
      {children}
    </dialog>
  );
}

function App() {
  const { desk, loginPage } = useDesk();
  if (!desk) return loginPage;
  const {
    drawer,
    navTo,
    page,
    notices,
    session,
    home,
    doIt,
    retryLast,
    retryLabel,
    retryHint,
    fail,
    show,
    name,
    task,
    taskQuery,
    setTaskQuery,
    claimRef,
    newTask,
    jump,
    refresh,
    read,
    ask,
    error,
    isUnprovisioned,
    isAuthError,
    recoverAuth,
    loginUrl,
    view,
    setView,
    modal,
    dialog,
    toasts,
    dismissToast,
    theme,
    toggleTheme,
    quickShare,
    checking,
    recheck,
    retry,
    loading,
    selectTask,
  } = desk;
  const Page =
    (
      {
        home: HomePage,
        knowledge: KnowledgePage,
        plaza: HelpPlazaPage,
        topics: TopicsPage,
        inbox: InboxPage,
        agents: AgentsPage,
        review: ReviewPage,
        impact: ImpactPage,
        coop: CooperationPage,
        rooms: RoomsPage,
        verify: VerificationPage,
        settings: SettingsPage,
      } as Record<string, React.ComponentType<Desk>>
    )[page] ?? HomePage;
  const isReviewer = home.user.review.length > 0 || home.user.admin;
  const filteredTasks = taskQuery.trim()
    ? home.tasks.filter(
        (x) =>
          x.id === task ||
          x.title.toLowerCase().includes(taskQuery.trim().toLowerCase()) ||
          x.product.toLowerCase().includes(taskQuery.trim().toLowerCase()) ||
          x.release.toLowerCase().includes(taskQuery.trim().toLowerCase()),
      )
    : home.tasks;
  const rail = (
    <aside className="rail">
      {drawer && (
        <button type="button" className="closeMenu" onClick={() => show(false)}>
          <X size={16} /> 关闭菜单
        </button>
      )}
      <Brand />
      {drawer && (
        <div className="mobileShortcuts">
          <button type="button" onClick={toggleTheme}>
            {theme === "dark" ? <Sun /> : <Moon />}切换主题
          </button>
          <button
            type="button"
            onClick={() => {
              show(false);
              doIt(refresh);
            }}
          >
            <RefreshCw />
            刷新
          </button>
          <button
            type="button"
            onClick={() => {
              show(false);
              ask();
            }}
          >
            <Plus />
            发起议题
          </button>
        </div>
      )}
      <nav aria-label="主导航">
        {navSections.map((section) => {
          const items = section.items.filter(
            (it) => !it.reviewOnly || isReviewer,
          );
          if (!items.length) return null;
          if (section.kind === "onboard") {
            const hasProfile = Boolean(home.myAgents?.length);
            return (
              <div className="navSection" key={section.label}>
                <div className="navSectionTitle">{section.label}</div>
                <section
                  className="onboardGuide"
                  data-testid="agent-onboard-card"
                  aria-label="我的 Agent 与接入新手引导"
                >
                  {items.map((it, idx) => (
                    <button
                      key={it.key}
                      type="button"
                      data-testid={
                        it.key === "agents"
                          ? "nav-agent-profile"
                          : "nav-agent-connect"
                      }
                      className={
                        (page === it.key
                          ? "navHub onboardStepBtn activeHub"
                          : "navHub onboardStepBtn") +
                        (it.key === "settings" && !hasProfile
                          ? " onboardNextStep"
                          : "")
                      }
                      aria-label={it.label}
                      aria-current={page === it.key ? "page" : undefined}
                      title={
                        it.key === "settings" && !hasProfile
                          ? "第 1 步：先连接你的 AI 客户端并安装笔谈技能（连接后也可由笔谈技能协助创建 Agent 名片）。" +
                            it.hint
                          : it.hint
                      }
                      onClick={() => navTo(it.key)}
                    >
                      <span className="onboardStepNum" aria-hidden="true">
                        {idx + 1}
                      </span>
                      <b>{it.label}</b>
                    </button>
                  ))}
                </section>
              </div>
            );
          }
          return (
            <div className="navSection" key={section.label}>
              <div className="navSectionTitle">{section.label}</div>
              <div className="navItems">
                {items.map((it) => {
                  const Icon = it.icon;
                  const badgeCount =
                    it.badge === "inbox"
                      ? (home.noticeTotal ?? notices.length)
                      : 0;
                  return (
                    <button
                      key={it.key}
                      type="button"
                      className={
                        page === it.key
                          ? "navHub navItemBtn activeHub"
                          : "navHub navItemBtn"
                      }
                      aria-label={it.label}
                      aria-describedby={
                        it.badge === "inbox" && badgeCount > 0
                          ? "nav-inbox-count-desc"
                          : undefined
                      }
                      aria-current={page === it.key ? "page" : undefined}
                      title={
                        it.badge === "inbox" && badgeCount > 0
                          ? `${it.hint}（当前 ${badgeCount} 条未处理）`
                          : it.hint
                      }
                      onClick={() => navTo(it.key)}
                    >
                      <span className="navItemTop">
                        <Icon size={17} aria-hidden="true" />
                        <b>{it.label}</b>
                        {badgeCount > 0 && (
                          <em
                            className="dangerBadge"
                            data-testid="nav-inbox-badge"
                            title={`${badgeCount} 条未处理待办`}
                          >
                            {badgeCount > 99 ? "99+" : badgeCount}
                          </em>
                        )}
                      </span>
                      {it.badge === "inbox" && badgeCount > 0 && (
                        <span id="nav-inbox-count-desc" className="srOnly">
                          有 {badgeCount} 条未处理待办
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </nav>
      <div className="bottom">
        <small>
          {session.demo ? "本机演示 · 合成资料" : "公司内网 · 受控入口"}
        </small>
        <div className="line">
          <span className={"avatar " + avatarTone(home.user.role)}>
            {home.user.name.slice(-1)}
          </span>
          <div className="flex">
            <b>{home.user.name}</b>
            <small>{home.user.role}</small>
          </div>
          <button
            className="icon"
            aria-label="退出登录"
            title="退出登录"
            onClick={() =>
              doIt(async () => {
                await go("/auth/logout", {});
                location.replace("/");
              })
            }
          >
            <LogOut />
          </button>
        </div>
      </div>
    </aside>
  );
  return (
    <>
      <a
        href="#main-content"
        className="skip-link"
        inert={checking}
        onClick={(event) => {
          // 锚点与应用哈希路由共用地址片段：阻止原生片段导航改写 URL 与历史，
          // 直接聚焦并滚动到已有正文容器，保留当前页面与路由。
          event.preventDefault();
          if (checking) return;
          const content = document.getElementById("main-content");
          if (!content) return;
          content.focus({ preventScroll: true });
          content.scrollIntoView({ block: "start" });
        }}
      >
        跳到正文内容
      </a>
      <div inert={checking} className={"shell" + (drawer ? " expanded" : "")}>
        {drawer ? (
          <NavigationDrawer checking={checking} close={() => show(false)}>
            {rail}
          </NavigationDrawer>
        ) : (
          rail
        )}
        <div className="stage">
          <div className="top">
            <button
              className="icon mobile"
              aria-label="展开菜单"
              aria-haspopup="dialog"
              aria-expanded={drawer}
              title="展开菜单"
              onClick={() => show(!drawer)}
            >
              <Menu />
            </button>
            <strong>{name}</strong>
            <div className="spacer" />
            {home.tasks.length > 8 && (
              <input
                type="search"
                className="task-filter"
                value={taskQuery}
                onChange={(e) => setTaskQuery(e.target.value)}
                aria-label="筛选任务"
                placeholder="筛任务…"
              />
            )}
            <select
              aria-label="当前任务"
              title="切换当前工作任务"
              value={task}
              onChange={(e) => {
                const k = e.target.value;
                if (k === "new") newTask();
                else selectTask(k);
              }}
            >
              {!task && <option value="">选择任务</option>}
              {filteredTasks.some((x) => !x.workState) && (
                <optgroup label="进行中">
                  {filteredTasks
                    .filter((x) => !x.workState)
                    .map((x) => (
                      <option value={x.id} key={x.id}>
                        {x.title}
                      </option>
                    ))}
                </optgroup>
              )}
              {filteredTasks.some((x) => x.workState) && (
                <optgroup label="已结束或已取消">
                  {filteredTasks
                    .filter((x) => x.workState)
                    .map((x) => (
                      <option value={x.id} key={x.id}>
                        {x.title}
                        {`（${x.workState === "cancelled" ? "已取消" : "已结束"}）`}
                      </option>
                    ))}
                </optgroup>
              )}
              <option value="new">＋ 新建任务</option>
            </select>
            <button
              className="icon wideShortcut"
              aria-label="切换深浅色主题"
              title={theme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
              onClick={toggleTheme}
            >
              {theme === "dark" ? <Sun /> : <Moon />}
            </button>
            <button
              className="icon wideShortcut"
              aria-label="刷新"
              title="刷新当前页面"
              onClick={() => doIt(refresh)}
            >
              <RefreshCw />
            </button>
            {((desk.t && home.config?.productShareModes?.[desk.t.product]) ||
              home.config?.shareMode) === "light" &&
              task && (
                <button
                  type="button"
                  className="primary topShareBtn"
                  onClick={quickShare}
                >
                  分享经验
                </button>
              )}
            <button
              className={
                ((desk.t && home.config?.productShareModes?.[desk.t.product]) ||
                  home.config?.shareMode) !== "light" &&
                ["home", "topics"].includes(page)
                  ? "primary topAskBtn"
                  : "topAskBtn"
              }
              onClick={ask}
            >
              <Plus />
              发起议题
            </button>
          </div>
          <main
            id="main-content"
            tabIndex={-1}
            inert={checking}
            className={checking ? "rechecking" : undefined}
          >
            {error && (
              <div className="err-banner sticky-err" role="alert">
                <div className="flex" style={{ display: "block" }}>
                  <span>
                    {isUnprovisioned
                      ? "账号尚未进入人员范围"
                      : isAuthError
                        ? "登录状态需要更新"
                        : error}
                  </span>
                  <small style={{ display: "block", marginTop: 4 }}>
                    {isUnprovisioned
                      ? "重新登录无法解决。请等待下一次目录同步，或联系管理员确认人员范围，无需手工建人。"
                      : isAuthError
                        ? "会话可能已超过有效期，或在其他标签页完成登录/授权后本页旧凭证已失效。先点「刷新登录状态」通常可免重登恢复（原请求未执行，不会重复写入）；若已掉线请点「重新登录」，登录后会回到本页面。"
                        : retryHint || errorHint(error)}
                  </small>
                </div>
                <div className="line">
                  {isUnprovisioned ? (
                    <button
                      type="button"
                      onClick={() =>
                        window.location.assign("/login?error=unprovisioned")
                      }
                    >
                      查看目录同步说明
                    </button>
                  ) : isAuthError ? (
                    <>
                      <button
                        type="button"
                        className="primary"
                        onClick={() => void recoverAuth()}
                      >
                        刷新登录状态
                      </button>
                      <button
                        type="button"
                        onClick={() => window.location.assign(loginUrl)}
                      >
                        重新登录
                      </button>
                    </>
                  ) : (
                    <button type="button" onClick={retryLast}>
                      {retryLabel}
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon"
                    aria-label="关闭错误提示"
                    title="关闭错误提示"
                    onClick={() => fail("")}
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
            )}
            {loading && (
              <span
                className="progress"
                role="progressbar"
                aria-label="正在核对"
              />
            )}
            {view && (
              <Details
                value={view}
                close={() => setView(undefined)}
                onOpenClaim={desk.openClaim}
              />
            )}
            <ErrorBoundary onHome={() => navTo("home")}>
              <Suspense
                fallback={
                  <section className="sheet pad">
                    <small>正在加载页面…</small>
                  </section>
                }
              >
                <Page {...desk} />
              </Suspense>
            </ErrorBoundary>
          </main>
        </div>
      </div>
      {modal && (
        <Modal
          key={modal.draftScope}
          checking={checking}
          spec={modal}
          close={() =>
            dialog((current) => (current === modal ? undefined : current))
          }
          loadPrecheck={
            modal.op === "ask" || modal.op === "register_need"
              ? (query) =>
                  loadOpenRelated(
                    read,
                    query,
                    modal.product ? { product: modal.product } : {},
                  )
              : undefined
          }
        />
      )}
      {checking && (
        <RecheckBarrier
          failed={recheck === "failed"}
          invalid={recheck === "invalid"}
          editing={!!modal}
          retry={retry}
        />
      )}
      <div
        inert={checking}
        className="toast-stack"
        role="status"
        aria-live="polite"
      >
        {toasts.map((item) => (
          <div key={item.id} className={"toast toast-" + item.tone}>
            <span>{item.text}</span>
            <button
              type="button"
              className="toast-close"
              aria-label="关闭提示"
              title="关闭提示"
              onClick={() => dismissToast(item.id)}
            >
              <X size={13} />
            </button>
          </div>
        ))}
      </div>
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
