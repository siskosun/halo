import {
  defaultSpaceName,
  type Source,
} from "../../packages/contracts/display.ts";
export {
  topicName,
  sourceName,
  defaultSpaceName,
} from "../../packages/contracts/display.ts";
import type { Home } from "../../packages/contracts/responses.ts";

// Format only labels. The underlying records, option values, links and MCP payloads keep their original keys.
export function spaceName(home: Pick<Home, "catalog">, key?: string) {
  if (!key) return "";
  const name = home.catalog.find((entry) => entry.product === key)?.name;
  if (name && name !== key) return name;
  return defaultSpaceName(key);
}

export function grantTaskName(home: Home, id: string) {
  const t = home.tasks.find((task) => task.id === id);
  if (!t) return "原任务不可见";
  const name = t.title + " · " + spaceName(home, t.product) + " · " + t.release;
  const matches = home.tasks.filter(
    (x) =>
      x.title === t.title && x.product === t.product && x.release === t.release,
  );
  if (matches.length === 1) return name;
  const created = t.at ? new Date(t.at).toLocaleString("zh-CN") : "";
  const clash = matches.filter(
    (x) =>
      x.at === t.at ||
      (x.at && new Date(x.at).toLocaleString("zh-CN") === created),
  );
  return (
    name +
    (created ? " · " + created + " 创建" : "") +
    (clash.length > 1 ? " · 尾号 " + id.slice(-8) : "")
  );
}

export function SourceDetails({ item }: { item: Source & { id?: string } }) {
  return (
    <details className="technicalDetails">
      <summary>来源详情</summary>
      <dl className="kv">
        <dt>来源</dt>
        <dd>{item.source}</dd>
        {item.revision && (
          <>
            <dt>版本</dt>
            <dd>{item.revision}</dd>
          </>
        )}
        {item.locator && (
          <>
            <dt>定位</dt>
            <dd>{item.locator}</dd>
          </>
        )}
        {item.id && (
          <>
            <dt>编号</dt>
            <dd>{item.id}</dd>
          </>
        )}
      </dl>
    </details>
  );
}
