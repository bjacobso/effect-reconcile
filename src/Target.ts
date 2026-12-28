import { Context, Effect, Layer, Ref, type Schema } from "effect";
import { TargetError } from "./Diagnostic.js";
import type { ProposedAction } from "./Plan.js";

/** The state of a resource that exists. */
export interface Observation {
  readonly body: Schema.Json;
  /** An opaque version token, if the target has one. */
  readonly version?: string | undefined;
}

export interface ApplyRequest {
  readonly id: string;
  readonly action: ProposedAction;
  /** The same for every attempt at this action of this plan, and for no other action. */
  readonly idempotencyKey: string;
  /** The whole encoded body the resource should have, or `null` to retire it. */
  readonly body: Schema.Json | null;
  /** The encoded patch of a `Change`; `null` for other actions. */
  readonly patch: Schema.Json | null;
  /** Digests from the plan. */
  readonly before: string | null;
  readonly after: string | null;
  /** The version token the plan saw. Pass it to a conditional write if there is one. */
  readonly expectedVersion?: string | undefined;
}

export interface TargetService {
  /** The current state of a resource, or `null` if it does not exist. */
  readonly observe: (id: string) => Effect.Effect<Observation | null, TargetError>;
  /**
   * Makes the change, or accepts it to be made later. Success does not count as
   * completion; only `observe` does. A failure may still have taken effect. The
   * same request can arrive again after a crash, with the same `idempotencyKey`.
   */
  readonly apply: (request: ApplyRequest) => Effect.Effect<void, TargetError>;
}

/** The system a plan is applied to. */
export class Target extends Context.Service<Target, TargetService>()("effect-reconcile/Target") {}

/**
 * A target in memory, for tests. It numbers versions from 1, refuses a write whose
 * `expectedVersion` is out of date, and ignores an idempotency key it has seen.
 */
export const layerMemory = (
  initial?: Iterable<readonly [id: string, body: Schema.Json]>,
): Layer.Layer<Target> =>
  Layer.effect(
    Target,
    Effect.gen(function* () {
      const resources = yield* Ref.make<
        ReadonlyMap<string, { body: Schema.Json; version: number }>
      >(new Map([...(initial ?? [])].map(([id, body]) => [id, { body, version: 1 }])));
      const seen = new Set<string>();
      return {
        observe: (id) =>
          Effect.map(Ref.get(resources), (all) => {
            const found = all.get(id);
            return found === undefined
              ? null
              : { body: found.body, version: String(found.version) };
          }),
        apply: ({ body, expectedVersion, id, idempotencyKey }) =>
          Effect.suspend(() => {
            if (seen.has(idempotencyKey)) return Effect.void;
            return Effect.flatMap(Ref.get(resources), (all) => {
              const current = all.get(id);
              if (expectedVersion !== undefined && String(current?.version) !== expectedVersion) {
                return Effect.fail(
                  new TargetError({ message: `"${id}" is not at version ${expectedVersion}` }),
                );
              }
              const next = new Map(all);
              if (body === null) next.delete(id);
              else next.set(id, { body, version: (current?.version ?? 0) + 1 });
              seen.add(idempotencyKey);
              return Ref.set(resources, next);
            });
          }),
      };
    }),
  );
