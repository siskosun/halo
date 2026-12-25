import { refreshDirectory } from "../../packages/adapters/identity.ts";
import type { Store } from "../../packages/db/store.ts";
import { observe, report } from "../../packages/db/telemetry.ts";

export async function initializeDirectory(
  db: Store,
  pull: () => Promise<unknown>,
) {
  try {
    await refreshDirectory(db, pull);
  } catch (error) {
    observe("directory_init_failed");
    report("directory_init_failed", {
      reason: error instanceof Error ? error.name : typeof error,
    });
  }
}
