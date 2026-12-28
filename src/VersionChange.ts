import { Effect, Result, Schema } from "effect";
import type { Digest } from "effect/crypto";
import type { Body } from "./Body.js";
import { type BodyError, ReconcileError } from "./Diagnostic.js";
import type { DigestFunction } from "./Digest.js";
import { compare } from "./internal/canonical.js";
import * as Plan from "./Plan.js";
import * as Reconcile from "./Reconcile.js";

/** One thing a version calls for, for one subject. */
export interface Outcome<A, Input> {
  /** Stable identity within the subject. It must not depend on the version. */
  readonly id: string;
  readonly body: A;
  /** What led to this outcome, such as the rule that matched and the facts it read. */
  readonly inputs: ReadonlyArray<Input>;
}

export interface Version<V> {
  readonly id: string;
  readonly value: V;
}

/** An outcome that already exists. */
export interface ObservedOutcome<A> {
  readonly subject: string;
  readonly outcome: string;
  readonly body: A;
  /** An opaque version token. See `Plan.Resource`. */
  readonly version?: string | undefined;
}

/** One outcome of one subject, seen from both versions and from the present. */
export interface Candidate<Subject, A> {
  readonly subject: Subject;
  readonly outcome: string;
  readonly from: A | null;
  readonly to: A | null;
  readonly observed: A | null;
}

/** Why a version called for an outcome. */
export interface Evidence<Input> {
  readonly version: string;
  readonly inputs: ReadonlyArray<Input>;
}

/** The reason on every action of a version-change plan. */
export interface Reason<Input> {
  readonly subject: string;
  readonly outcome: string;
  readonly scopes: ReadonlyArray<string>;
  /** `null` if the old version does not call for the outcome. */
  readonly from: Evidence<Input> | null;
  /** `null` if the new version does not call for the outcome. */
  readonly to: Evidence<Input> | null;
  /** The version that decided the action: the old one if pinned, otherwise the new one. */
  readonly governedBy: string;
  readonly pinned: boolean;
  /** The caller's explanation of a pin or an override. */
  readonly note: string | null;
}

export type Format<A, Patch, Input> = Plan.Format<A, Patch, Reason<Input>>;
export type VersionPlan<A, Patch, Input> = Plan.Plan<A, Patch, Reason<Input>>;

/** The plan format for a version change, given a schema for the evaluator's inputs. */
export const format = <A, Patch, Input>(options: {
  readonly body: Body<A, Patch>;
  readonly input: Schema.ConstraintCodec<Input, unknown>;
  /** Defaults to `Digest.sha256`. */
  readonly digest?: DigestFunction | undefined;
}): Format<A, Patch, Input> => {
  const evidence = Schema.NullOr(
    Schema.Struct({ version: Schema.String, inputs: Schema.Array(options.input) }),
  );
  return Plan.format({
    body: options.body,
    digest: options.digest,
    reason: Schema.Struct({
      subject: Schema.String,
      outcome: Schema.String,
      scopes: Schema.Array(Schema.String),
      from: evidence,
      to: evidence,
      governedBy: Schema.String,
      pinned: Schema.Boolean,
      note: Schema.NullOr(Schema.String),
    }),
  });
};

/** The id of the action for a subject's outcome: `subject/outcome`, escaped as in JSON Pointer. */
export const actionId = (subject: string, outcome: string): string =>
  [subject, outcome].map((part) => part.replaceAll("~", "~0").replaceAll("/", "~1")).join("/");

export interface PlanInput<V, Subject extends { readonly id: string }, A, Input> {
  /** Names the snapshot that `subjects` and `observed` were read from. */
  readonly basis: string;
  readonly from: Version<V>;
  readonly to: Version<V>;
  readonly subjects: ReadonlyArray<Subject>;
  /** Must be pure: both versions are evaluated against the same subject. */
  readonly evaluate: (version: V, subject: Subject) => ReadonlyArray<Outcome<A, Input>>;
  /** Groups for `impact`. A subject can be in any number of them. */
  readonly scopes?: ((subject: Subject) => ReadonlyArray<string>) | undefined;
  /**
   * What exists now. Without it, the old version's outcomes are assumed to exist,
   * which shows the effect of the change but may not match reality.
   */
  readonly observed?: ReadonlyArray<ObservedOutcome<A>> | undefined;
  /**
   * Return an explanation to keep an outcome on the old version. If it exists it
   * is left exactly as it is, even if a still older version made it. If not, the
   * old version decides whether to add it. To pin a whole subject, pin all of
   * its outcomes.
   */
  readonly pin?: ((candidate: Candidate<Subject, A>) => string | undefined) | undefined;
  /** Overrides the action for an outcome that is not pinned. See `Reconcile.Decision`. */
  readonly decide?:
    | ((candidate: Candidate<Subject, A>) =>
        | {
            readonly action: NonNullable<Reconcile.Decision<never>["action"]>;
            readonly note: string;
          }
        | undefined)
    | undefined;
}

const unique = <T>(
  what: string,
  items: ReadonlyArray<T>,
  id: (item: T) => string,
): Result.Result<Map<string, T>, ReconcileError> => {
  const byId = new Map(items.map((item) => [id(item), item]));
  if (byId.size === items.length) return Result.succeed(byId);
  const duplicate = id(items.find((item) => byId.get(id(item)) !== item)!);
  return Result.fail(
    new ReconcileError({
      reason: "duplicate-id",
      ids: [duplicate],
      message: `Two ${what} have the id "${duplicate}"`,
    }),
  );
};

/**
 * Evaluates two versions against one snapshot of subjects and plans the move from
 * one to the other. An existing outcome that neither version calls for is kept.
 */
export const plan = <V, Subject extends { readonly id: string }, A, Patch, Input>(
  format: Format<A, Patch, Input>,
  input: PlanInput<V, Subject, A, Input>,
): Effect.Effect<VersionPlan<A, Patch, Input>, ReconcileError | BodyError, Digest.Digest> =>
  Effect.gen(function* () {
    const subjects = yield* Effect.fromResult(unique("subjects", input.subjects, ({ id }) => id));
    const existing =
      input.observed === undefined
        ? undefined
        : yield* Effect.fromResult(
            unique("observed outcomes", input.observed, (item) =>
              actionId(item.subject, item.outcome),
            ),
          );
    const observedBySubject = new Map<string, Array<ObservedOutcome<A>>>();
    for (const item of existing?.values() ?? []) {
      if (!subjects.has(item.subject)) {
        return yield* new ReconcileError({
          reason: "inconsistent-snapshot",
          ids: [item.subject],
          message: `An outcome was observed for "${item.subject}", which is not among the subjects`,
        });
      }
      const items = observedBySubject.get(item.subject) ?? [];
      items.push(item);
      observedBySubject.set(item.subject, items);
    }

    const desired: Array<Plan.Resource<A>> = [];
    const observed: Array<Plan.Resource<A>> = [];
    const decisions = new Map<string, Reconcile.Decision<Reason<Input>>>();
    for (const subject of subjects.values()) {
      const evaluate = (version: Version<V>) =>
        Effect.fromResult(
          unique(
            `outcomes of "${subject.id}" under "${version.id}"`,
            input.evaluate(version.value, subject),
            ({ id }) => id,
          ),
        );
      const from = yield* evaluate(input.from);
      const to = yield* evaluate(input.to);
      const present = new Map<string, Pick<ObservedOutcome<A>, "body" | "version">>(
        existing === undefined
          ? from
          : (observedBySubject.get(subject.id) ?? []).map((item) => [item.outcome, item]),
      );
      const scopes = input.scopes?.(subject) ?? [];

      for (const outcome of new Set([...from.keys(), ...to.keys(), ...present.keys()])) {
        const id = actionId(subject.id, outcome);
        const old = from.get(outcome);
        const next = to.get(outcome);
        const now = present.get(outcome);
        const candidate: Candidate<Subject, A> = {
          subject,
          outcome,
          from: old?.body ?? null,
          to: next?.body ?? null,
          observed: now?.body ?? null,
        };
        const pin = input.pin?.(candidate);
        const pinned = pin !== undefined;
        const override = pinned ? undefined : input.decide?.(candidate);
        const addPinned = pinned && now === undefined && old !== undefined;
        const want = addPinned ? old : next;
        if (want !== undefined) desired.push({ id, body: want.body });
        if (now !== undefined) observed.push({ id, body: now.body, version: now.version });

        const evidence = (version: Version<V>, found: Outcome<A, Input> | undefined) =>
          found === undefined ? null : { version: version.id, inputs: found.inputs };
        const unexplained = old === undefined && next === undefined;
        decisions.set(id, {
          action: override?.action ?? ((pinned && !addPinned) || unexplained ? "keep" : undefined),
          reason: {
            subject: subject.id,
            outcome,
            scopes,
            from: evidence(input.from, old),
            to: evidence(input.to, next),
            governedBy: pinned ? input.from.id : input.to.id,
            pinned,
            note: pin ?? override?.note ?? null,
          },
        });
      }
    }
    return yield* Reconcile.plan(format, {
      basis: input.basis,
      desired,
      observed,
      // An outcome that is already as wanted needs no override.
      decide: ({ _tag, id }) => {
        const { action, reason } = decisions.get(id)!;
        return { reason, action: _tag === "Same" ? undefined : action };
      },
    });
  });

export interface Tally extends Plan.Counts {
  /** Subjects with at least one action that changes something. */
  readonly subjectsAffected: number;
  /** Actions decided by the old version because of a pin. */
  readonly pinned: number;
}

type AnyAction = Plan.Action<unknown, unknown, Reason<unknown>>;

const tally = (actions: ReadonlyArray<AnyAction>): Tally => ({
  ...Plan.count(actions),
  subjectsAffected: new Set(actions.filter(Plan.isEffective).map(({ reason }) => reason.subject))
    .size,
  pinned: actions.filter(({ reason }) => reason.pinned).length,
});

const byScope = (actions: ReadonlyArray<AnyAction>) => {
  const groups = new Map<string, Array<AnyAction>>();
  for (const action of actions) {
    for (const scope of new Set(action.reason.scopes)) {
      const group = groups.get(scope) ?? [];
      group.push(action);
      groups.set(scope, group);
    }
  }
  return [...groups].sort(([a], [b]) => compare(a, b));
};

/** Counts for the whole plan and for each scope. Scopes can overlap, so they need not add up. */
export const impact = <A, Patch, Input>(
  plan: VersionPlan<A, Patch, Input>,
): {
  readonly total: Tally;
  readonly byScope: ReadonlyArray<Tally & { readonly scope: string }>;
} => ({
  total: tally(plan.actions),
  byScope: byScope(plan.actions).map(([scope, actions]) => ({ scope, ...tally(actions) })),
});

/** The plan's actions for each subject, in order of subject id. */
export const bySubject = <A, Patch, Input>(
  plan: VersionPlan<A, Patch, Input>,
): ReadonlyArray<{
  readonly subject: string;
  readonly actions: ReadonlyArray<Plan.Action<A, Patch, Reason<Input>>>;
}> => {
  const groups = new Map<string, Array<Plan.Action<A, Patch, Reason<Input>>>>();
  for (const action of plan.actions) {
    const group = groups.get(action.reason.subject) ?? [];
    group.push(action);
    groups.set(action.reason.subject, group);
  }
  return [...groups]
    .map(([subject, actions]) => ({ subject, actions }))
    .sort((a, b) => compare(a.subject, b.subject));
};

/** An action followed back to the snapshot, versions, and inputs behind it. */
export interface Trace<Input> extends Reason<Input> {
  readonly id: string;
  readonly action: Plan.Action<unknown, unknown, unknown>["_tag"];
  readonly basis: string;
}

const traceOf = <Input>(
  basis: string,
  { id, _tag, reason }: Plan.Action<unknown, unknown, Reason<Input>>,
): Trace<Input> => ({ id, action: _tag, basis, ...reason });

/** Traces one action, or gives `undefined` if the plan has none with that id. */
export const trace = <A, Patch, Input>(
  plan: VersionPlan<A, Patch, Input>,
  id: string,
): Trace<Input> | undefined => {
  const action = plan.actions.find((item) => item.id === id);
  return action === undefined ? undefined : traceOf(plan.basis, action);
};

/** Traces the first few changes of each kind in the plan, optionally within one scope. */
export const samples = <A, Patch, Input>(
  plan: VersionPlan<A, Patch, Input>,
  options?: { readonly limit?: number | undefined; readonly scope?: string | undefined },
): ReadonlyArray<Trace<Input>> => {
  const taken = new Map<string, number>();
  return plan.actions
    .filter(Plan.isEffective)
    .filter(({ reason }) => options?.scope === undefined || reason.scopes.includes(options.scope))
    .filter(({ _tag }) => {
      const count = taken.get(_tag) ?? 0;
      taken.set(_tag, count + 1);
      return count < (options?.limit ?? 5);
    })
    .map((action) => traceOf(plan.basis, action));
};
