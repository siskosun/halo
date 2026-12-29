import { hash, type Item } from "./model.ts";

export function sourceKey(source: string, revision: string) {
  const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");
  return "v2:" + hash(hex(source) + ":" + hex(revision));
}

export function pendingLegacy(system: Item, digest: string) {
  const at = system.tombstones?.[digest];
  const receipt = system.resolvedTombstones?.[digest];
  return (
    !!at && !(receipt?.at === at && system.sourceTombstones?.[receipt.key])
  );
}

export function sourceWithdrawn(
  system: Item,
  source: string,
  revision: string,
) {
  return (
    !!system.sourceTombstones?.[sourceKey(source, revision)] ||
    (!!system.tombstones &&
      pendingLegacy(system, hash(source + "@" + revision)))
  );
}
