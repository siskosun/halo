import { check } from "./model.ts";

export const SESSION_MINUTES_MIN = 5;
export const SESSION_MINUTES_MAX = 10080;
export const SESSION_MINUTES_DEFAULT = 60;
export const SESSION_ABSOLUTE_MINUTES_DEFAULT = 8 * 60;

function sessionDuration(
  name: string,
  fallback: number,
  max = SESSION_MINUTES_MAX,
) {
  const raw = process.env[name]?.trim();
  const minutes = raw ? Number(raw) : fallback;
  check(
    Number.isInteger(minutes) &&
      minutes >= SESSION_MINUTES_MIN &&
      minutes <= max,
    `${name} 范围 ${SESSION_MINUTES_MIN} 至 ${max} 分钟`,
  );
  return minutes;
}

export function readSessionMinutes() {
  return sessionDuration(
    "WB_SESSION_MINUTES",
    SESSION_MINUTES_DEFAULT,
    SESSION_MINUTES_MAX,
  );
}

export function readSessionAbsoluteMinutes() {
  return sessionDuration(
    "WB_SESSION_ABSOLUTE_MINUTES",
    SESSION_ABSOLUTE_MINUTES_DEFAULT,
  );
}
