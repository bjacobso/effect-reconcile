import { Effect, Result, Schema } from "effect";
import type { Digest } from "effect/crypto";
import * as Body from "./Body.js";
import { type BodyError, ReconcileError } from "./Diagnostic.js";
import { compare } from "./internal/canonical.js";
import { contentId, HASH_CONCURRENCY } from "./internal/planId.js";
import {
  type Action,
  type Format,
  isEffective,
  type Plan,
  PLAN_FORMAT,
  PLAN_VERSION,
  type ProposedAction,
  type Resource,
  type Scope,
} from "./Plan.js";

/** How the desired and observed sides of one resource compare. */
export type Difference<A> = {
  readonly id: string;
  /**
   * Which side moved away from the base: only the desired one, only the observed
   * one, or both. `unknown` when the plan was given no base.
   */
  readonly changedBy: "desired" | "observed" | "both" | "unknown";
  /** What happens if the decision names no action. */
  readonly byDefault: "apply" | "keep" | "block";
} & (
  | { readonly _tag: "OnlyDesired"; readonly desired: Resource<A>; readonly observed: null }
  | { readonly _tag: "OnlyObserved"; readonly desired: null; readonly observed: Resource<A> }
  | { readonly _tag: "Differs"; readonly desired: Resource<A>; readonly observed: Resource<A> }
  | { readonly _tag: "Same"; readonly desired: Resource<A>; readonly observed: Resource<A> }
);

/** Why an action is in the plan and, optionally, a different action than the default. */
export interface Decision<Reason> {
  readonly reason: Reason;
  /**
   * - `apply`: add, change, or retire, whichever the difference calls for.
   * - `replace`: retire and recreate instead of changing in place. Only for `Differs`.
   * - `keep`: leave the observed side as it is.
   * - `block`: refuse to choose.
   */
  readonly action?: "apply" | "replace" | "keep" | "block" | undefined;
}

export interface PlanInput<A, Reason> {
  /** Names the snapshot both sets were read from. See `Plan.basis`. */
  readonly basis: string;
  /** Defaults to `complete`. */
  readonly scope?: Scope | undefined;
  readonly desired: ReadonlyArray<Resource<A>>;
  readonly observed: ReadonlyArray<Resource<A>>;
  /**
   * Digests by id as of the last time the two sides agreed. With a base, a
   * difference made only on the observed side is kept, and one made on both sides
   * is blocked. Without one, the desired side wins.
   */
  readonly base?: ReadonlyMap<string, string> | undefined;
  /** Called once per resource, in id order. Must be pure. */
  readonly decide: (difference: Difference<A>) => Decision<Reason>;
}

const index = <A>(
  side: string,
  resources: ReadonlyArray<Resource<A>>,
): Result.Result<Map<string, Resource<A>>, ReconcileError> => {
  const byId = new Map<string, Resource<A>>();
  for (const resource of resources) {
    if (byId.has(resource.id)) {
      return Result.fail(
        new ReconcileError({
          reason: "duplicate-id",
          ids: [resource.id],
          message: `The ${side} set has two resources with the id "${resource.id}"`,
        }),
      );
    }
    byId.set(resource.id, resource);
  }
  return Result.succeed(byId);
};

const changedBy = (
  base: ReadonlyMap<string, string> | undefined,
  id: string,
  before: string | null,
  after: string | null,
): Difference<never>["changedBy"] => {
  if (base === undefined) return "unknown";
  const agreed = base.get(id) ?? null;
  if (before === agreed) return "desired";
  return after === agreed ? "observed" : "both";
};

const proposals = {
  OnlyDesired: "Add",
  OnlyObserved: "Retire",
  Differs: "Change",
} as const satisfies Record<string, ProposedAction>;

/** The ids of one dependency cycle among `remaining`, none of which can come first. */
const findCycle = (remaining: ReadonlyMap<string, ReadonlyArray<string>>): Array<string> => {
  const path: Array<string> = [];
  let id = [...remaining.keys()][0]!;
  while (!path.includes(id)) {
    path.push(id);
    id = remaining.get(id)!.find((next) => remaining.has(next))!;
  }
  return path.slice(path.indexOf(id));
};

const order = <A, Patch, Reason>(
  actions: ReadonlyArray<Action<A, Patch, Reason>>,
): Result.Result<ReadonlyArray<Action<A, Patch, Reason>>, ReconcileError> => {
  const byId = new Map(actions.map((action) => [action.id, action]));
  const remaining = new Map(actions.map(({ id, dependsOn }) => [id, dependsOn]));
  const out: Array<Action<A, Patch, Reason>> = [];
  while (remaining.size > 0) {
    // `actions` is sorted by id, so each round is too.
    const ready = [...remaining].filter(([, ids]) => !ids.some((id) => remaining.has(id)));
    if (ready.length === 0) {
      const ids = findCycle(remaining);
      return Result.fail(
        new ReconcileError({
          reason: "dependency-cycle",
          ids,
          message: `Resources depend on each other: ${[...ids, ids[0]].join(" -> ")}`,
        }),
      );
    }
    for (const [id] of ready) {
      remaining.delete(id);
      out.push(byId.get(id)!);
    }
  }
  return Result.succeed(out);
};

/** One resource on both sides, with its digests or the reason it has none. */
interface Pair<A> {
  readonly id: string;
  readonly want: Resource<A> | null;
  readonly have: Resource<A> | null;
  readonly digests: Result.Result<
    { readonly before: string | null; readonly after: string | null },
    BodyError
  >;
}

/** The ordered actions for `pairs`, which are sorted by id. */
const propose = <A, Patch, Reason>(
  format: Format<A, Patch, Reason>,
  input: PlanInput<A, Reason>,
  desired: ReadonlyMap<string, Resource<A>>,
  observed: ReadonlyMap<string, Resource<A>>,
  pairs: ReadonlyArray<Pair<A>>,
): Result.Result<ReadonlyArray<Action<A, Patch, Reason>>, ReconcileError | BodyError> =>
  Result.gen(function* () {
    const actions = new Map<string, Action<A, Patch, Reason>>();
    for (const { digests, have, id, want } of pairs) {
      const { after, before } = yield* digests;
      const by = changedBy(input.base, id, before, after);
      const common = {
        id,
        changedBy: by,
        byDefault:
          before === after || by === "observed" ? "keep" : by === "both" ? "block" : "apply",
      } as const;
      const difference: Difference<A> =
        want === null
          ? { ...common, _tag: "OnlyObserved", desired: null, observed: have! }
          : have === null
            ? { ...common, _tag: "OnlyDesired", desired: want, observed: null }
            : {
                ...common,
                _tag: before === after ? "Same" : "Differs",
                desired: want,
                observed: have,
              };

      const decision = input.decide(difference);
      const chosen = decision.action ?? difference.byDefault;
      if (
        (difference._tag === "Same" && chosen !== "keep") ||
        (chosen === "replace" && difference._tag !== "Differs")
      ) {
        return yield* Result.fail(
          new ReconcileError({
            reason: "invalid-decision",
            ids: [id],
            message: `"${chosen}" is not possible for "${id}", whose difference is ${difference._tag}`,
          }),
        );
      }
      const base = {
        id,
        before,
        after,
        ...(have?.version === undefined ? {} : { expectedVersion: have.version }),
        dependsOn: [],
        reason: decision.reason,
      };
      if (difference._tag === "Same" || chosen === "keep") {
        actions.set(id, { ...base, _tag: "Keep" });
      } else if (chosen === "block") {
        actions.set(id, { ...base, _tag: "Blocked", proposed: proposals[difference._tag] });
      } else if (difference._tag === "OnlyObserved") {
        actions.set(id, { ...base, _tag: "Retire" });
      } else if (difference._tag === "OnlyDesired" || chosen === "replace") {
        actions.set(id, {
          ...base,
          _tag: chosen === "replace" ? "Replace" : "Add",
          body: difference.desired.body,
        });
      } else {
        const patch = yield* Body.diff(
          format.body,
          id,
          difference.observed.body,
          difference.desired.body,
        );
        actions.set(id, { ...base, _tag: "Change", patch });
      }
    }

    // A resource comes after what it will depend on, and is retired only after
    // everything that depended on it has been changed or retired.
    const edges = new Map([...actions.keys()].map((id) => [id, new Set<string>()]));
    const missing = (id: string, dependency: string, why: string) =>
      Result.fail(
        new ReconcileError({
          reason: "missing-dependency",
          ids: [id, dependency],
          message: `"${id}" depends on "${dependency}", which ${why}`,
        }),
      );
    for (const [id, action] of actions) {
      const isSame = action.before === action.after;
      const isKept = action._tag === "Keep";
      if (action._tag !== "Retire" && (isSame || !isKept)) {
        for (const dependency of desired.get(id)?.dependsOn ?? []) {
          const other = actions.get(dependency);
          const exists = other === undefined ? observed.has(dependency) : other._tag !== "Retire";
          if (!exists || (other?._tag === "Keep" && other.before === null)) {
            return yield* missing(id, dependency, "will not exist");
          }
          if (!isKept && other !== undefined && other._tag !== "Keep") {
            edges.get(id)!.add(dependency);
          }
        }
      }
      // An unchanged resource has the dependencies the desired set gives it.
      if (isSame) continue;
      for (const dependency of observed.get(id)?.dependsOn ?? []) {
        if (actions.get(dependency)?._tag !== "Retire") continue;
        if (isKept) return yield* missing(id, dependency, "would be retired");
        edges.get(dependency)!.add(id);
      }
    }

    return yield* order(
      [...actions.values()].map((action) => ({
        ...action,
        dependsOn: [...edges.get(action.id)!].sort(compare),
      })),
    );
  });

/**
 * Compares a desired set with an observed set and gives one action per resource.
 * The same inputs, in any order, give the same plan with the same id.
 *
 * Nothing here has happened yet. An action is a proposal; `Adoption` carries it
 * out and records when it is observed to be complete.
 */
export const plan = <A, Patch, Reason>(
  format: Format<A, Patch, Reason>,
  input: PlanInput<A, Reason>,
): Effect.Effect<Plan<A, Patch, Reason>, ReconcileError | BodyError, Digest.Digest> =>
  Effect.gen(function* () {
    const scope = input.scope ?? "complete";
    const desired = yield* Effect.fromResult(index("desired", input.desired));
    const observed = yield* Effect.fromResult(index("observed", input.observed));
    const digestOf = (resource: Resource<A> | null) =>
      resource === null
        ? Effect.succeed(null)
        : Effect.flatMap(
            Effect.fromResult(Body.encode(format.body, resource.id, resource.body)),
            format.digest,
          );

    const ids = [...new Set([...desired.keys(), ...(scope === "complete" ? observed.keys() : [])])];
    // A failure is kept with its resource, so that the first one by id is reported.
    const pairs = yield* Effect.forEach(
      ids.sort(compare),
      (id) => {
        const want = desired.get(id) ?? null;
        const have = observed.get(id) ?? null;
        return Effect.all({ before: digestOf(have), after: digestOf(want) }).pipe(
          Effect.result,
          Effect.map((digests): Pair<A> => ({ id, want, have, digests })),
        );
      },
      { concurrency: HASH_CONCURRENCY },
    );
    const actions = yield* Effect.fromResult(propose(format, input, desired, observed, pairs));
    const content = {
      format: PLAN_FORMAT,
      version: PLAN_VERSION,
      differ: format.body.name,
      basis: input.basis,
      scope,
      actions,
    } as const;
    const encoded = yield* Effect.fromResult(
      Result.mapError(
        Schema.encodeResult(format.schema)({ ...content, id: "" }),
        (error) =>
          new ReconcileError({ reason: "unencodable-plan", ids: [], message: error.message }),
      ),
    );
    return { ...content, id: yield* contentId(format.digest, encoded as Schema.JsonObject) };
  });

/** Whether a plan would change anything or needs someone to decide something. */
export const isConverged = <A, Patch, Reason>(plan: Plan<A, Patch, Reason>): boolean =>
  !plan.actions.some((action) => isEffective(action) || action._tag === "Blocked");
