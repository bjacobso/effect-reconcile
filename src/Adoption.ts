import { Clock, Effect, Result, Schema } from "effect";
import type { Digest } from "effect/crypto";
import {
  type Adoption,
  AdoptionStore,
  type Event,
  type Failure,
  type Item,
  type ItemStatus,
  type Status,
} from "./AdoptionStore.js";
import * as Body from "./Body.js";
import {
  AdoptionError,
  type AdoptionStoreError,
  BodyError,
  type Drift,
  type DriftError,
  type TargetError,
} from "./Diagnostic.js";
import { contentId, HASH_CONCURRENCY } from "./internal/planId.js";
import * as Plan from "./Plan.js";
import { Target } from "./Target.js";

const transitions: Readonly<Record<Status, Partial<Readonly<Record<Event, Status>>>>> = {
  pending: { start: "running", abort: "aborted" },
  running: { pause: "paused", complete: "completed", fail: "failed", abort: "aborted" },
  paused: { resume: "running", abort: "aborted" },
  failed: { resume: "running", abort: "aborted" },
  completed: {},
  aborted: {},
};

/** The status after an event, or `undefined` if the event is not allowed. */
export const transition = (status: Status, event: Event): Status | undefined =>
  transitions[status][event];

/** An adoption and the plan it carries out. The plan is not stored with it. */
export interface Spec<A, Patch, Reason> {
  /** Chosen by the caller, and unique in the store. */
  readonly id: string;
  readonly format: Plan.Format<A, Patch, Reason>;
  readonly plan: Plan.Plan<A, Patch, Reason>;
}

/** An adoption with its items, in the plan's order. */
export interface Snapshot {
  readonly adoption: Adoption;
  readonly items: ReadonlyArray<Item>;
}

type StoreFailure = AdoptionError | AdoptionStoreError;

/** Stops a chunk. It is recorded on the adoption, so it never reaches the caller. */
class Stop {
  readonly _tag = "Stop";
  constructor(readonly failure: Failure) {}
}

/** The current state of an adoption. */
export const get = (id: string): Effect.Effect<Snapshot, StoreFailure, AdoptionStore> =>
  Effect.gen(function* () {
    const store = yield* AdoptionStore;
    const adoption = yield* store.get(id);
    if (adoption === null) {
      return yield* new AdoptionError({
        reason: "not-found",
        id,
        message: `There is no adoption "${id}"`,
      });
    }
    return { adoption, items: yield* store.items(id) };
  });

/** How many items there are with each status. */
export const progress = (items: ReadonlyArray<Item>): Readonly<Record<ItemStatus, number>> => {
  const counts = { proposed: 0, attempted: 0, complete: 0, kept: 0, blocked: 0 };
  for (const { status } of items) counts[status] += 1;
  return counts;
};

/** Applies an event, retrying if another writer got in between. */
const send = (
  id: string,
  event: Event,
  failure: Failure | null,
  onIllegal: "fail" | "ignore",
): Effect.Effect<void, StoreFailure, AdoptionStore> =>
  Effect.gen(function* () {
    const store = yield* AdoptionStore;
    while (true) {
      const { adoption } = yield* get(id);
      const status = transition(adoption.status, event);
      if (status === undefined) {
        if (onIllegal === "ignore") return;
        return yield* new AdoptionError({
          reason: "invalid-transition",
          id,
          message: `Cannot ${event} an adoption that is ${adoption.status}`,
        });
      }
      const at = yield* Clock.currentTimeMillis;
      const updated = yield* store.update({
        ...adoption,
        status,
        failure,
        transitions: [...adoption.transitions, { event, at }],
        revision: adoption.revision + 1,
      });
      if (updated) return;
    }
  });

const verifyPlan = <A, Patch, Reason>({
  format,
  id,
  plan,
}: Spec<A, Patch, Reason>): Effect.Effect<void, AdoptionError, Digest.Digest> =>
  Effect.gen(function* () {
    const encoded = Schema.encodeResult(format.schema)(plan);
    if (
      Result.isFailure(encoded) ||
      (yield* contentId(format.digest, encoded.success as Schema.JsonObject)) !== plan.id
    ) {
      return yield* new AdoptionError({
        reason: "invalid-plan",
        id,
        message: "The plan's content does not match its id",
      });
    }
  });

const load = <A, Patch, Reason>(
  spec: Spec<A, Patch, Reason>,
): Effect.Effect<Snapshot, StoreFailure, AdoptionStore> =>
  Effect.gen(function* () {
    const snapshot = yield* get(spec.id);
    if (snapshot.adoption.planId !== spec.plan.id) {
      return yield* new AdoptionError({
        reason: "wrong-plan",
        id: spec.id,
        message: `The adoption is for the plan ${snapshot.adoption.planId}, not ${spec.plan.id}`,
      });
    }
    return snapshot;
  });

/**
 * Records a new, `pending` adoption. It changes nothing in the target. A plan
 * with blocked actions is refused unless `allowBlocked` is set; then those
 * actions, and everything that depends on them, are left out.
 */
export const create = <A, Patch, Reason>(
  spec: Spec<A, Patch, Reason> & {
    /** How many actions one `step` handles. */
    readonly chunkSize: number;
    readonly allowBlocked?: boolean | undefined;
  },
): Effect.Effect<Snapshot, StoreFailure, AdoptionStore | Digest.Digest> =>
  Effect.gen(function* () {
    const { chunkSize, id, plan } = spec;
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
      return yield* new AdoptionError({
        reason: "invalid-chunk-size",
        id,
        message: `The chunk size must be a positive integer, not ${chunkSize}`,
      });
    }
    yield* verifyPlan(spec);
    const blocked = new Set<string>();
    const items = plan.actions.map((action): Item => {
      const isBlocked =
        action._tag === "Blocked" || action.dependsOn.some((dependency) => blocked.has(dependency));
      if (isBlocked) blocked.add(action.id);
      return {
        id: action.id,
        status: isBlocked ? "blocked" : action._tag === "Keep" ? "kept" : "proposed",
        attempts: 0,
        acknowledged: false,
        error: null,
        revision: 0,
      };
    });
    if (blocked.size > 0 && spec.allowBlocked !== true) {
      return yield* new AdoptionError({
        reason: "plan-blocked",
        id,
        message: `The plan has blocked actions: ${[...blocked].join(", ")}`,
      });
    }
    const adoption: Adoption = {
      id,
      planId: plan.id,
      status: "pending",
      chunkSize,
      failure: null,
      transitions: [],
      revision: 0,
    };
    if (!(yield* (yield* AdoptionStore).create(adoption, items))) {
      return yield* new AdoptionError({
        reason: "already-exists",
        id,
        message: `There already is an adoption "${id}"`,
      });
    }
    return { adoption, items };
  });

interface Observed<A> {
  readonly encoded: Schema.Json;
  readonly version: string | undefined;
  readonly body: A;
}

interface Current<A> extends Observed<A> {
  readonly digest: string;
}

const observe = <A, Patch, Reason>(
  format: Plan.Format<A, Patch, Reason>,
  id: string,
): Effect.Effect<Observed<A> | null, TargetError | BodyError, Target> =>
  Effect.gen(function* () {
    const observation = yield* (yield* Target).observe(id);
    if (observation === null) return null;
    const body = yield* Effect.fromResult(Body.decode(format.body, id, observation.body));
    const encoded = yield* Effect.fromResult(Body.encode(format.body, id, body));
    return { encoded, version: observation.version, body };
  });

const withDigest = <A, Patch, Reason>(
  format: Plan.Format<A, Patch, Reason>,
  observed: Observed<A> | null,
): Effect.Effect<Current<A> | null, never, Digest.Digest> =>
  observed === null
    ? Effect.succeed(null)
    : Effect.map(format.digest(observed.encoded), (digest) => ({ ...observed, digest }));

/** Compares what was observed with what the action needs, given what was already tried. */
const compare = <A, Patch, Reason>(
  action: Plan.Action<A, Patch, Reason>,
  item: Item,
  current: Current<A> | null,
): "complete" | "unchanged" | Drift => {
  if ((current?.digest ?? null) === action.after) return "complete";
  // An attempted replacement can be seen halfway, with the old resource gone.
  if (action._tag === "Replace" && item.attempts > 0 && current === null) return "unchanged";
  // Once accepted, the target may touch the resource before the change shows.
  const { before, id } = action;
  return Plan.driftOf(item.acknowledged ? { id, before } : action, current) ?? "unchanged";
};

/** Fails if any action still to be sent no longer finds its resource as the plan saw it. */
const preflight = <A, Patch, Reason>(
  { format, plan }: Spec<A, Patch, Reason>,
  items: ReadonlyArray<Item>,
): Effect.Effect<void, DriftError | TargetError | BodyError, Target | Digest.Digest> =>
  Effect.gen(function* () {
    const open = new Map(items.filter(isOpen).map((item) => [item.id, item]));
    // The target is asked about one resource at a time; only the hashing overlaps.
    const observations = yield* Effect.forEach(
      plan.actions.filter(({ id }) => open.has(id)),
      (action) =>
        Effect.map(observe(format, action.id), (observed) => ({
          action,
          item: open.get(action.id)!,
          observed,
        })),
    );
    const results = yield* Effect.forEach(
      observations,
      ({ action, item, observed }) =>
        Effect.map(withDigest(format, observed), (current) => compare(action, item, current)),
      { concurrency: HASH_CONCURRENCY },
    );
    const drift = results.filter((result): result is Drift => typeof result === "object");
    if (drift.length > 0) return yield* Plan.driftError(plan.id, drift);
  });

const isOpen = ({ status }: Item): boolean => status === "proposed" || status === "attempted";

const begin = <A, Patch, Reason>(
  spec: Spec<A, Patch, Reason>,
  event: "start" | "resume",
): Effect.Effect<
  Snapshot,
  StoreFailure | DriftError | TargetError | BodyError,
  AdoptionStore | Target | Digest.Digest
> =>
  Effect.gen(function* () {
    yield* verifyPlan(spec);
    const { adoption, items } = yield* load(spec);
    if (transition(adoption.status, event) !== undefined) yield* preflight(spec, items);
    yield* send(spec.id, event, null, "fail");
    return yield* get(spec.id);
  });

/**
 * Moves a `pending` adoption to `running`. Every action's precondition is checked
 * first. If the plan is stale this fails with `DriftError` and nothing is applied.
 */
export const start = <A, Patch, Reason>(spec: Spec<A, Patch, Reason>) => begin(spec, "start");

/**
 * Moves a `paused` or `failed` adoption back to `running`, after checking the
 * actions that are left as `start` does. An adoption cut off by a crash is still
 * `running` and needs no resume: call `run` or `step` again.
 */
export const resume = <A, Patch, Reason>(spec: Spec<A, Patch, Reason>) => begin(spec, "resume");

/** Stops a running adoption before its next action. */
export const pause = (id: string): Effect.Effect<Snapshot, StoreFailure, AdoptionStore> =>
  Effect.andThen(send(id, "pause", null, "fail"), get(id));

/** Stops an adoption for good, before its next action. What was applied stays applied. */
export const abort = (id: string): Effect.Effect<Snapshot, StoreFailure, AdoptionStore> =>
  Effect.andThen(send(id, "abort", null, "fail"), get(id));

const describe = ({ actual, expected, reason }: Drift): string => {
  const show = (value: string | null) => value ?? "nothing";
  return `Expected the ${reason} ${show(expected)} but found ${show(actual)}`;
};

/** Brings one item as far as it will go now. Gives the item as it was last stored. */
const advance = <A, Patch, Reason>(
  { format, id: adoptionId, plan }: Spec<A, Patch, Reason>,
  action: Plan.Action<A, Patch, Reason>,
  initial: Item,
): Effect.Effect<Item, StoreFailure | Stop, AdoptionStore | Target | Digest.Digest> =>
  Effect.gen(function* () {
    const store = yield* AdoptionStore;
    const target = yield* Target;
    const { id } = action;
    let item = initial;
    const save = (changes: Partial<Item>) =>
      Effect.gen(function* () {
        const next = { ...item, ...changes, revision: item.revision + 1 };
        if (!(yield* store.updateItem(adoptionId, next))) {
          return yield* new AdoptionError({
            reason: "conflict",
            id: adoptionId,
            message: `Something else is also working on "${id}"`,
          });
        }
        item = next;
      });
    const stop = (error: TargetError | BodyError) =>
      new Stop({
        reason: error._tag === "BodyError" ? "body" : "target",
        id,
        message: error.message,
      });
    /** Settles the item if the change shows, and otherwise gives the unchanged state. */
    const check = Effect.gen(function* () {
      const observed = yield* Effect.mapError(observe(format, id), stop);
      const current = yield* withDigest(format, observed);
      const result = compare(action, item, current);
      if (typeof result === "object") {
        return yield* Effect.fail(new Stop({ reason: "drift", id, message: describe(result) }));
      }
      if (result === "complete") yield* save({ status: "complete", error: null });
      return current;
    });

    const current = yield* check;
    if (item.status === "complete" || item.acknowledged || !Plan.isEffective(action)) return item;

    const prepared = Effect.gen(function* () {
      const after = yield* Effect.fromResult(Plan.bodyAfter(format, action, current?.body ?? null));
      const body =
        after === null ? null : yield* Effect.fromResult(Body.encode(format.body, id, after));
      if ((body === null ? null : yield* format.digest(body)) !== action.after) {
        return yield* new BodyError({
          reason: "patch",
          id,
          message: "The patched body does not match the plan's digest",
        });
      }
      return body;
    });
    const body = yield* Effect.mapError(prepared, stop);
    // Stored before anything is sent, so that a crash leaves a record of the attempt.
    yield* save({ status: "attempted", attempts: item.attempts + 1, error: null });
    yield* target
      .apply({
        id,
        action: action._tag,
        idempotencyKey: JSON.stringify([plan.id, id]),
        body,
        patch: action._tag === "Change" ? Schema.encodeSync(format.body.patch)(action.patch) : null,
        before: action.before,
        after: action.after,
        expectedVersion: action.expectedVersion,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.andThen(save({ error: error.message }), Effect.fail(stop(error))),
        ),
      );
    yield* save({ acknowledged: true });
    yield* check;
    return item;
  });

const chunk = <A, Patch, Reason>(
  spec: Spec<A, Patch, Reason>,
): Effect.Effect<
  Snapshot & { readonly progressed: boolean },
  StoreFailure,
  AdoptionStore | Target | Digest.Digest
> =>
  Effect.gen(function* () {
    const store = yield* AdoptionStore;
    const before = yield* load(spec);
    if (before.adoption.status !== "running") return { ...before, progressed: false };

    const actions = new Map(spec.plan.actions.map((action) => [action.id, action]));
    const items = new Map(before.items.map((item) => [item.id, item]));
    let handled = 0;
    const work = Effect.gen(function* () {
      for (const item of before.items) {
        if (!isOpen(item)) continue;
        const action = actions.get(item.id)!;
        if (action.dependsOn.some((id) => items.get(id)?.status !== "complete")) continue;
        // Looking again at an accepted change is not counted, or waiting for
        // enough of them would keep everything else from being sent.
        if (!item.acknowledged) {
          if (handled >= before.adoption.chunkSize) continue;
          handled += 1;
        }
        if ((yield* store.get(spec.id))?.status !== "running") return;
        items.set(item.id, yield* advance(spec, action, item));
      }
      if (![...items.values()].some(isOpen)) yield* send(spec.id, "complete", null, "ignore");
    });
    // The failure is not recorded if the adoption was paused or aborted meanwhile.
    // After a pause, resuming runs into it again.
    yield* Effect.catchTag(work, "Stop", ({ failure }) => send(spec.id, "fail", failure, "ignore"));

    const after = yield* get(spec.id);
    const progressed =
      after.adoption.revision !== before.adoption.revision ||
      after.items.some(({ id, revision }, index) => {
        const old = before.items[index];
        return old?.id !== id || old.revision !== revision;
      });
    return { ...after, progressed };
  });

/**
 * Handles one chunk of a `running` adoption, one action at a time and in the
 * plan's order; in any other status it does nothing. `progressed` is `false` when
 * all that is left is to wait for the target.
 *
 * Each action's precondition is checked again just before it is sent. The first
 * drift or error moves the adoption to `failed`, which is in the result, not the
 * error channel. Do not run one adoption from two places at once: a second runner
 * can mistake an attempt in progress for one cut off by a crash and send it again.
 */
export const step = <A, Patch, Reason>(spec: Spec<A, Patch, Reason>) =>
  Effect.andThen(verifyPlan(spec), chunk(spec));

/**
 * Handles chunks until the adoption is no longer `running`, or until all that is
 * left is to wait for the target. It is then still `running`; call this
 * again later.
 */
export const run = <A, Patch, Reason>(
  spec: Spec<A, Patch, Reason>,
): Effect.Effect<Snapshot, StoreFailure, AdoptionStore | Target | Digest.Digest> =>
  Effect.gen(function* () {
    yield* verifyPlan(spec);
    while (true) {
      const { adoption, items, progressed } = yield* chunk(spec);
      if (!progressed || adoption.status !== "running") return { adoption, items };
    }
  });
