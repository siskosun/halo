import type { Item, State } from "./model.ts";

export type ShareMode = "strict" | "light";
export type UiMode = "full" | "pilot";
export type RateLimitMode = "memory" | "postgres" | "gateway";

export function envShareMode(): ShareMode {
  const raw = (process.env.WB_SHARE_MODE || "").trim().toLowerCase();
  if (!raw || raw === "light") return "light";
  if (raw === "strict") return "strict";
  throw Error("WB_SHARE_MODE 仅支持 strict 或 light");
}

export function envUiMode(): UiMode {
  const raw = (process.env.WB_UI_MODE || "").trim().toLowerCase();
  if (!raw) return envShareMode() === "light" ? "pilot" : "full";
  if (raw === "full" || raw === "pilot") return raw;
  throw Error("WB_UI_MODE 仅支持 full 或 pilot");
}

export function envRateLimitMode(): RateLimitMode {
  const raw = (process.env.WB_RATE_LIMIT_MODE || "").trim().toLowerCase();
  if (!raw || raw === "memory") return "memory";
  if (raw === "postgres" || raw === "gateway") return raw;
  throw Error("WB_RATE_LIMIT_MODE 仅支持 memory、postgres 或 gateway");
}

export function shareModeOf(s: State, product?: string): ShareMode {
  const prodMode = product ? s.policies?.[product]?.shareMode : undefined;
  if (prodMode === "light" || prodMode === "strict") return prodMode;
  const sysMode = s.policies?.system?.shareMode;
  if (sysMode === "light" || sysMode === "strict") return sysMode;
  return envShareMode();
}

export function isLightShare(s: State, product?: string): boolean {
  return shareModeOf(s, product) === "light";
}

export function isVisibleShareClaim(s: State, x: Item | undefined): boolean {
  if (!x || x.state === "rejected") return false;
  if (x.reviewedBy) return true;
  return x.state === "shared" && isLightShare(s, x.product);
}
