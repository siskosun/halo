// 自然日按北京时间 00:00 重置。
export const daySlot = (ms: number) => Math.floor((ms + 8 * 3600000) / 86400000);

// Unix 纪元是周四，沿用 +3 的历史编号，周一 00:00 翻周。
export const weekSlot = (ms: number) => Math.floor((daySlot(ms) + 3) / 7);
