import { createHash } from "node:crypto";
import { Effect, Result, Schema } from "effect";
import type { Digest as Crypto } from "effect/crypto";
import { Body, Diagnostic, Digest, Plan, Reconcile, Target } from "../src/index.js";

const nodeHash = (text: string) => createHash("sha256").update(text).digest("hex");

/** The digest that tests expect, computed without the library's own hashing. */
export const digest = (value: Schema.Json): string => nodeHash(Digest.canonicalJson(value));
export const customDigest = Digest.fromTextHash(nodeHash);

export const Setting = Schema.Struct({ value: Schema.Number, tags: Schema.Array(Schema.String) });
export type Setting = typeof Setting.Type;
export const setting = (value: number, ...tags: ReadonlyArray<string>): Setting => ({
  value,
  tags,
});

export const format = Plan.format({
  body: Body.jsonPatch(Setting),
  reason: Schema.String,
  digest: customDigest,
});

export const resources = (
  bodies: Readonly<Record<string, Setting>>,
): ReadonlyArray<Plan.Resource<Setting>> =>
  Object.entries(bodies).map(([id, body]) => ({ id, body }));

export const planOf = (
  input: Partial<Reconcile.PlanInput<Setting, string>> &
    Pick<Reconcile.PlanInput<Setting, string>, "desired" | "observed">,
) =>
  Reconcile.plan(format, {
    basis: "snapshot-1",
    decide: ({ _tag }) => ({ reason: _tag }),
    ...input,
  });

export const makePlan = (input: Parameters<typeof planOf>[0]) => Effect.orDie(planOf(input));

/** Runs an effect for a fixture that several tests share. */
export const runFixture = <A, E>(effect: Effect.Effect<A, E, Crypto.Digest>): Promise<A> =>
  Effect.runPromise(Effect.provide(effect, Digest.layerWebCrypto));

export const failureOf = <A, E>(result: Result.Result<A, E>): E => {
  if (Result.isSuccess(result)) throw new Error("Expected a failure");
  return result.failure;
};

/** A target whose calls can be inspected and broken. It does not deduplicate requests itself. */
export const makeTarget = (initial: Readonly<Record<string, Schema.Json>>) => {
  const state = new Map(Object.entries(initial));
  const versions = new Map(Object.keys(initial).map((id) => [id, 1]));
  const requests: Array<Target.ApplyRequest> = [];
  const hooks: {
    before?: (request: Target.ApplyRequest) => Effect.Effect<void, Diagnostic.TargetError>;
    after?: (request: Target.ApplyRequest) => Effect.Effect<void, Diagnostic.TargetError>;
    /** Accept requests without carrying them out. */
    defer?: boolean;
  } = {};
  const write = (id: string, body: Schema.Json | null) => {
    if (body === null) state.delete(id);
    else state.set(id, body);
    versions.set(id, (versions.get(id) ?? 0) + 1);
  };
  const service: Target.TargetService = {
    observe: (id) =>
      Effect.sync(() =>
        state.has(id) ? { body: state.get(id)!, version: String(versions.get(id)) } : null,
      ),
    apply: (request) =>
      Effect.gen(function* () {
        requests.push(request);
        yield* hooks.before?.(request) ?? Effect.void;
        if (hooks.defer !== true) write(request.id, request.body);
        yield* hooks.after?.(request) ?? Effect.void;
      }),
  };
  return {
    service,
    requests,
    hooks,
    write,
    state: () => Object.fromEntries([...state].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
};
