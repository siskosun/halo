// These are negative compile-time tests. A widened record or an accidental
// string index signature turns @ts-expect-error into a failing unused directive.
import {
  get,
  put,
  values,
  type Auth,
  type State,
} from "../packages/domain/model.ts";
import type { Store } from "../packages/db/store.ts";

export async function checkRecordContracts(s: State, db: Store, auth: Auth) {
  const task = get(s, "tasks", "t");
  const grant = await db.point("grants", "g");
  const draft = values(s.drafts)[0];
  const claim = s.claims.c;
  auth.publishSpaces = grant?.publishSpaces;
  // @ts-expect-error field typo on a DB grant
  auth.publishSpaces = grant?.publishSpace;
  // @ts-expect-error a single product is not a publication scope
  auth.publishSpaces = "A";
  // @ts-expect-error forbids unknown properties on a direct lookup
  s.grants.g.abilities = [];
  // @ts-expect-error incorrect type for the task release
  put(s, "tasks", { ...task, release: 42 });
  // @ts-expect-error revision must be numeric
  draft.revision = "new";
  // @ts-expect-error capture field typo
  draft.fields.capusle = {};
  // @ts-expect-error no unrecognized claim states
  claim.state = "approved";
  // @ts-expect-error id arrays cannot contain numeric ids
  claim.parents.push(1);
}
