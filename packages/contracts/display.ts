export function defaultSpaceName(key: string) {
  if (key === "ENG-COMMON") return "通用工程实践";
  if (key === "GAME-DEV") return "游戏开发工坊";
  return /^[A-Z]$/.test(key) ? "产品 " + key : key;
}

// Only the server-generated title pattern has a draft suffix. Never trim ordinary titles or card bodies.
export function topicName(text: string) {
  return text.replace(
    /(个人锦囊 · [^·\n]+) · [a-f0-9]{8}(?=$|[\s，。「」“”）】])/gu,
    "$1",
  );
}

export type Source = { source: string; revision?: string; locator?: string };

export function sourceName({ source, revision, locator }: Source) {
  const generated = /^(capsule|share|draft):[\w.-]+$/i.test(source);
  const personal =
    /^personal-D-[\da-f-]{36}$/i.test(revision || "") ||
    /^repro:D-[\da-f-]{36}$/i.test(locator || "");
  const name = generated
    ? personal
      ? "个人锦囊 · 作者自述"
      : source.startsWith("capsule:")
        ? "锦囊材料"
        : "经验分享材料"
    : source;
  return [
    name,
    revision &&
      !(generated && (personal || revision === "1")) &&
      "版本 " + revision,
    locator &&
      !/^repro:D-[\da-f-]{36}$/i.test(locator) &&
      !/^https?:\/\//i.test(locator) &&
      locator,
  ]
    .filter(Boolean)
    .join(" · ");
}
