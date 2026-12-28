import { Effect, Result, Schema } from "effect";
import type { Digest } from "effect/crypto";
import * as Body from "./Body.js";
import { type BodyError, type Drift, DriftError, PlanDecodeError } from "./Diagnostic.js";
import { type DigestFunction, sha256 } from "./Digest.js";
import { compare } from "./internal/canonical.js";
import { contentId, HASH_CONCURRENCY } from "./internal/planId.js";

export const PLAN_FORMAT = "effect-reconcile/plan";
export const PLAN_VERSION = 1;

/** One thing to reconcile, as it should be or as it is. */
export interface Resource<A> {
  /** Stable identity. The same thing has the same id in both sets. */
  readonly id: string;
  readonly body: A;
  /** Resources that must exist first. */
  readonly dependsOn?: ReadonlyArray<string> | undefined;
  /** An opaque version token of an observed resource, such as a row version or an ETag. */
  readonly version?: string | undefined;
}

interface ActionBase<Reason> {
  readonly id: string;
  /** Digest of the observed body, or `null` if it was not there. */
  readonly before: string | null;
  /**
   * Digest of the desired body, or `null` if it should not be there. A `Keep`
   * whose digests differ leaves a difference alone on purpose.
   */
  readonly after: string | null;
  /** The observed version token. Applying requires it to be unchanged. */
  readonly expectedVersion?: string;
  /** Actions in this plan that must be complete before this one. */
  readonly dependsOn: ReadonlyArray<string>;
  readonly reason: Reason;
}

export type ProposedAction = "Add" | "Change" | "Replace" | "Retire";

export interface Add<A, Reason> extends ActionBase<Reason> {
  readonly _tag: "Add";
  readonly body: A;
}
export interface Change<Patch, Reason> extends ActionBase<Reason> {
  readonly _tag: "Change";
  readonly patch: Patch;
}
/** Retire the observed resource and create the desired one under the same id. */
export interface Replace<A, Reason> extends ActionBase<Reason> {
  readonly _tag: "Replace";
  readonly body: A;
}
export interface Retire<Reason> extends ActionBase<Reason> {
  readonly _tag: "Retire";
}
export interface Keep<Reason> extends ActionBase<Reason> {
  readonly _tag: "Keep";
}
/** The plan refuses to choose. Someone has to decide, and then make a new plan. */
export interface Blocked<Reason> extends ActionBase<Reason> {
  readonly _tag: "Blocked";
  readonly proposed: ProposedAction;
}

/** What to do about one resource. */
export type Action<A, Patch, Reason> =
  | Add<A, Reason>
  | Change<Patch, Reason>
  | Replace<A, Reason>
  | Retire<Reason>
  | Keep<Reason>
  | Blocked<Reason>;

/**
 * `complete` means the desired set is everything, so an observed resource it
 * leaves out is retired. `partial` compares only the desired resources.
 */
export type Scope = "complete" | "partial";

export interface Plan<A, Patch, Reason> {
  readonly format: typeof PLAN_FORMAT;
  readonly version: typeof PLAN_VERSION;
  /** Digest of everything else in the plan. */
  readonly id: string;
  /** The name of the `Body` that made the patches. */
  readonly differ: string;
  /**
   * The snapshot the plan was derived from, such as a log position. Opaque here.
   * Both sets must have been read from that one snapshot.
   */
  readonly basis: string;
  readonly scope: Scope;
  /** One action per resource, dependencies first, then by id. */
  readonly actions: ReadonlyArray<Action<A, Patch, Reason>>;
}

/** What plans of one kind have in common. Define it once and pass it everywhere. */
export interface Format<A, Patch, Reason> {
  readonly body: Body.Body<A, Patch>;
  readonly reason: Schema.Codec<Reason, Schema.Json>;
  readonly digest: DigestFunction;
  readonly schema: Schema.Codec<Plan<A, Patch, Reason>, Schema.Json>;
}

export const format = <A, Patch, Reason>(options: {
  readonly body: Body.Body<A, Patch>;
  readonly reason: Schema.ConstraintCodec<Reason, unknown>;
  /** Defaults to `Digest.sha256`. One that needs no service can be given as it is. */
  readonly digest?: DigestFunction | undefined;
}): Format<A, Patch, Reason> => {
  const reason = Schema.toCodecJson(options.reason);
  const base = {
    id: Schema.String,
    before: Schema.NullOr(Schema.String),
    after: Schema.NullOr(Schema.String),
    expectedVersion: Schema.optionalKey(Schema.String),
    dependsOn: Schema.Array(Schema.String),
    reason,
  };
  const body = options.body.schema;
  const schema = Schema.Struct({
    format: Schema.Literal(PLAN_FORMAT),
    version: Schema.Literal(PLAN_VERSION),
    id: Schema.String,
    differ: Schema.String,
    basis: Schema.String,
    scope: Schema.Literals(["complete", "partial"]),
    actions: Schema.Array(
      Schema.Union([
        Schema.TaggedStruct("Add", { ...base, body }),
        Schema.TaggedStruct("Change", { ...base, patch: options.body.patch }),
        Schema.TaggedStruct("Replace", { ...base, body }),
        Schema.TaggedStruct("Retire", base),
        Schema.TaggedStruct("Keep", base),
        Schema.TaggedStruct("Blocked", {
          ...base,
          proposed: Schema.Literals(["Add", "Change", "Replace", "Retire"]),
        }),
      ]),
    ),
  });
  return {
    body: options.body,
    reason,
    digest: options.digest ?? sha256,
    schema: Schema.toCodecJson(schema),
  };
};

/** A plan as JSON, for review or storage. */
export const encode = <A, Patch, Reason>(
  format: Format<A, Patch, Reason>,
  plan: Plan<A, Patch, Reason>,
): Schema.Json => Schema.encodeSync(format.schema)(plan);

/** Everything `decode` checks except the id. */
const decodeContent = <A, Patch, Reason>(
  format: Format<A, Patch, Reason>,
  input: unknown,
): Result.Result<Plan<A, Patch, Reason>, PlanDecodeError> => {
  const fail = (reason: PlanDecodeError["reason"], message: string) =>
    Result.fail(new PlanDecodeError({ reason, message }));
  const header: {
    readonly format?: unknown;
    readonly version?: unknown;
    readonly differ?: unknown;
  } = typeof input === "object" && input !== null ? input : {};
  if (header.format === PLAN_FORMAT && header.version !== PLAN_VERSION) {
    return fail(
      "unsupported-version",
      `Plan version ${String(header.version)} is not supported; expected ${PLAN_VERSION}`,
    );
  }
  if (typeof header.differ === "string" && header.differ !== format.body.name) {
    return fail(
      "differ-mismatch",
      `The plan was made with the differ "${header.differ}", not "${format.body.name}"`,
    );
  }
  const decoded = Schema.decodeUnknownResult(format.schema, { onExcessProperty: "error" })(input);
  if (Result.isFailure(decoded)) return fail("schema", decoded.failure.message);
  return Result.succeed(decoded.success);
};

/**
 * Reads a plan from parsed JSON. It fails if the plan was made with another
 * differ, has unknown fields, or no longer matches its own id. The id is a
 * checksum, not a signature: whoever can edit a plan can also recompute it.
 */
export const decode = <A, Patch, Reason>(
  format: Format<A, Patch, Reason>,
  input: unknown,
): Effect.Effect<Plan<A, Patch, Reason>, PlanDecodeError, Digest.Digest> =>
  Effect.gen(function* () {
    const plan = yield* Effect.fromResult(decodeContent(format, input));
    if ((yield* contentId(format.digest, input as Schema.JsonObject)) !== plan.id) {
      return yield* new PlanDecodeError({
        reason: "digest-mismatch",
        message: "The plan's content does not match its id",
      });
    }
    return plan;
  });

export interface Counts {
  readonly add: number;
  readonly change: number;
  readonly replace: number;
  readonly retire: number;
  readonly keep: number;
  readonly blocked: number;
}

/** How many actions there are of each kind. */
export const count = (
  actions: ReadonlyArray<{ readonly _tag: Action<unknown, unknown, unknown>["_tag"] }>,
): Counts => {
  const of = (tag: string) => actions.filter(({ _tag }) => _tag === tag).length;
  return {
    add: of("Add"),
    change: of("Change"),
    replace: of("Replace"),
    retire: of("Retire"),
    keep: of("Keep"),
    blocked: of("Blocked"),
  };
};

/** Whether applying the action would change its resource. */
export const isEffective = <A, Patch, Reason>(
  action: Action<A, Patch, Reason>,
): action is Exclude<Action<A, Patch, Reason>, Keep<Reason> | Blocked<Reason>> =>
  action._tag !== "Keep" && action._tag !== "Blocked";

/** Compares an action's precondition with the state its resource is in now. */
export const driftOf = (
  action: Pick<ActionBase<unknown>, "id" | "before" | "expectedVersion">,
  actual: { readonly digest: string; readonly version?: string | undefined } | null,
): Drift | undefined => {
  const digest = actual?.digest ?? null;
  if (digest !== action.before) {
    return { id: action.id, reason: "digest", expected: action.before, actual: digest };
  }
  const version = actual?.version ?? null;
  return action.expectedVersion !== undefined && version !== action.expectedVersion
    ? { id: action.id, reason: "version", expected: action.expectedVersion, actual: version }
    : undefined;
};

export const driftError = (planId: string, drift: ReadonlyArray<Drift>): DriftError =>
  new DriftError({
    planId,
    drift,
    message: `The plan is stale: ${drift.length} resource(s) changed since it was made (${drift
      .slice(0, 5)
      .map(({ id }) => id)
      .join(", ")}${drift.length > 5 ? ", …" : ""})`,
  });

/** The body a resource has after an action, or `null` if it is then gone. */
export const bodyAfter = <A, Patch, Reason>(
  format: Format<A, Patch, Reason>,
  action: Action<A, Patch, Reason>,
  current: A | null,
): Result.Result<A | null, BodyError> => {
  if (action._tag === "Add" || action._tag === "Replace") return Result.succeed(action.body);
  if (action._tag === "Retire") return Result.succeed(null);
  return action._tag === "Change" && current !== null
    ? Body.patch(format.body, action.id, current, action.patch)
    : Result.succeed(current);
};

/**
 * Applies a plan to a set of resources in memory, for a preview or a test. Like
 * the real thing, it refuses a stale plan. Blocked actions change nothing.
 */
export const simulate = <A, Patch, Reason>(
  format: Format<A, Patch, Reason>,
  plan: Plan<A, Patch, Reason>,
  observed: ReadonlyArray<Resource<A>>,
): Effect.Effect<
  ReadonlyArray<{ readonly id: string; readonly body: A }>,
  BodyError | DriftError,
  Digest.Digest
> =>
  Effect.gen(function* () {
    const resources = new Map(observed.map((resource) => [resource.id, resource]));
    const bodies = new Map(observed.map(({ id, body }) => [id, body]));
    const effective = plan.actions.filter(isEffective);
    // Encoded in order, so that the first body that cannot be is the one reported.
    const encoded = yield* Effect.forEach(effective, ({ id }) => {
      const resource = resources.get(id);
      return Effect.fromResult(
        resource === undefined
          ? Result.succeed(undefined)
          : Body.encode(format.body, id, resource.body),
      );
    });
    // `undefined` stands for a missing resource, because a body can be `null`.
    const digests = yield* Effect.forEach(
      encoded,
      (body) => (body === undefined ? Effect.undefined : format.digest(body)),
      { concurrency: HASH_CONCURRENCY },
    );
    const drift = effective.flatMap((action, i) => {
      const digest = digests[i];
      const version = resources.get(action.id)?.version;
      return driftOf(action, digest === undefined ? null : { digest, version }) ?? [];
    });
    if (drift.length > 0) return yield* driftError(plan.id, drift);
    for (const action of plan.actions) {
      const after = yield* Effect.fromResult(
        bodyAfter(format, action, bodies.get(action.id) ?? null),
      );
      if (after === null) bodies.delete(action.id);
      else bodies.set(action.id, after);
    }
    return [...bodies].map(([id, body]) => ({ id, body })).sort((a, b) => compare(a.id, b.id));
  });
