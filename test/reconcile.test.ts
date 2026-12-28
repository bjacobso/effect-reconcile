import { describe, expect, it, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Body, Digest, type KeyedArray, Plan, Reconcile } from "../src/index.js";
import {
  customDigest,
  digest,
  format,
  makePlan,
  planOf,
  resources,
  runFixture,
  type Setting,
  setting,
} from "./helpers.js";

const tags = (plan: Plan.Plan<unknown, unknown, unknown>) =>
  plan.actions.map(({ _tag, id }) => `${_tag} ${id}`);
const digests = (bodies: Readonly<Record<string, Setting>>) =>
  new Map(Object.entries(bodies).map(([id, body]) => [id, digest(body)]));

layer(Digest.layerWebCrypto)("Reconcile.plan", (it) => {
  it.effect("gives one action per resource with digests and a reason", () =>
    Effect.gen(function* () {
      const plan = yield* makePlan({
        desired: resources({ added: setting(1), changed: setting(2), same: setting(3) }),
        observed: [
          ...resources({ gone: setting(4), same: setting(3) }),
          { id: "changed", body: setting(1), version: "7" },
        ],
      });
      expect(plan.actions).toEqual([
        {
          _tag: "Add",
          id: "added",
          before: null,
          after: digest(setting(1)),
          dependsOn: [],
          reason: "OnlyDesired",
          body: setting(1),
        },
        {
          _tag: "Change",
          id: "changed",
          before: digest(setting(1)),
          after: digest(setting(2)),
          expectedVersion: "7",
          dependsOn: [],
          reason: "Differs",
          patch: [{ op: "replace", path: "/value", value: 2 }],
        },
        {
          _tag: "Retire",
          id: "gone",
          before: digest(setting(4)),
          after: null,
          dependsOn: [],
          reason: "OnlyObserved",
        },
        {
          _tag: "Keep",
          id: "same",
          before: digest(setting(3)),
          after: digest(setting(3)),
          dependsOn: [],
          reason: "Same",
        },
      ]);
      expect(Plan.count(plan.actions)).toEqual({
        add: 1,
        change: 1,
        replace: 0,
        retire: 1,
        keep: 1,
        blocked: 0,
      });
    }),
  );

  it.effect("leaves unlisted resources out of a partial plan", () =>
    Effect.gen(function* () {
      const plan = yield* makePlan({
        scope: "partial",
        desired: resources({ a: setting(1) }),
        observed: resources({ b: setting(1) }),
      });
      expect(tags(plan)).toEqual(["Add a"]);
    }),
  );

  it.effect("lets the caller replace, keep, block, or force", () =>
    Effect.gen(function* () {
      const actions = { a: "replace", b: "keep", c: "block" } as const;
      const plan = yield* makePlan({
        desired: resources({ a: setting(2), b: setting(2), c: setting(2) }),
        observed: resources({ a: setting(1), b: setting(1), c: setting(1), d: setting(1) }),
        base: digests({ a: setting(1), b: setting(1), c: setting(1) }),
        decide: ({ id }) => ({
          reason: id,
          action: id === "d" ? "apply" : actions[id as keyof typeof actions],
        }),
      });
      expect(tags(plan)).toEqual(["Replace a", "Keep b", "Blocked c", "Retire d"]);
      // A difference kept on purpose stays visible.
      expect(plan.actions[1]).toMatchObject({
        before: digest(setting(1)),
        after: digest(setting(2)),
      });
      expect(plan.actions[2]).toMatchObject({ proposed: "Change" });
      expect(Reconcile.isConverged(plan)).toBe(false);
    }),
  );

  it.effect("uses a base to tell a local edit from a conflict", () =>
    Effect.gen(function* () {
      const [v1, v2, v3] = [setting(1), setting(2), setting(3)];
      const seen: Record<string, string> = {};
      const plan = yield* makePlan({
        base: digests({ ours: v1, theirs: v1, both: v1, dropped: v1, droppedEdited: v1, lost: v1 }),
        desired: resources({ ours: v2, theirs: v1, both: v2, lost: v1, adopted: v1 }),
        observed: resources({
          ours: v1,
          theirs: v3,
          both: v3,
          dropped: v1,
          droppedEdited: v3,
          unmanaged: v1,
          adopted: v2,
        }),
        decide: (difference) => {
          seen[difference.id] = difference.changedBy;
          return { reason: difference.changedBy };
        },
      });
      expect(tags(plan)).toEqual([
        "Blocked adopted",
        "Blocked both",
        "Retire dropped",
        "Blocked droppedEdited",
        "Keep lost",
        "Change ours",
        "Keep theirs",
        "Keep unmanaged",
      ]);
      expect(seen).toMatchObject({ ours: "desired", theirs: "observed", both: "both" });
    }),
  );

  it.effect("rejects duplicate ids and impossible decisions", () =>
    Effect.gen(function* () {
      const twice = [...resources({ a: setting(1) }), ...resources({ a: setting(2) })];
      expect(yield* Effect.flip(planOf({ desired: twice, observed: [] }))).toMatchObject({
        _tag: "ReconcileError",
        reason: "duplicate-id",
        ids: ["a"],
      });
      expect(yield* Effect.flip(planOf({ desired: [], observed: twice }))).toMatchObject({
        reason: "duplicate-id",
      });
      expect(
        yield* Effect.flip(
          planOf({
            desired: resources({ a: setting(1) }),
            observed: [],
            decide: () => ({ reason: "", action: "replace" }),
          }),
        ),
      ).toMatchObject({ reason: "invalid-decision", ids: ["a"] });
    }),
  );

  it.effect("orders additions after, and retirements before, what they depend on", () =>
    Effect.gen(function* () {
      const body = setting(1);
      const plan = yield* makePlan({
        desired: [
          { id: "a", body, dependsOn: ["z"] },
          { id: "m", body: setting(2) },
          { id: "z", body, dependsOn: ["y"] },
          { id: "y", body },
        ],
        observed: [
          { id: "m", body, dependsOn: ["b"] },
          { id: "b", body },
          { id: "c", body, dependsOn: ["b"] },
        ],
      });
      // "b" goes only once "m" has let go of it and "c" is gone.
      expect(tags(plan)).toEqual(["Retire c", "Change m", "Add y", "Retire b", "Add z", "Add a"]);
      expect(plan.actions.find(({ id }) => id === "b")?.dependsOn).toEqual(["c", "m"]);
    }),
  );

  it.effect("rejects cycles and dependencies that will not exist", () =>
    Effect.gen(function* () {
      const body = setting(1);
      const cycle = yield* Effect.flip(
        planOf({
          observed: [],
          desired: [
            { id: "a", body, dependsOn: ["b"] },
            { id: "b", body, dependsOn: ["c"] },
            { id: "c", body, dependsOn: ["b"] },
          ],
        }),
      );
      expect(cycle).toMatchObject({ reason: "dependency-cycle", ids: ["b", "c"] });
      const missing = { reason: "missing-dependency", ids: ["a", "b"] };
      const needsB = [{ id: "a", body, dependsOn: ["b"] }];
      expect(yield* Effect.flip(planOf({ desired: needsB, observed: [] }))).toMatchObject(missing);
      expect(
        yield* Effect.flip(planOf({ desired: needsB, observed: resources({ b: body }) })),
      ).toMatchObject(missing);
      // Kept as it is, "a" would be left pointing at a retired "b".
      expect(
        yield* Effect.flip(
          planOf({
            desired: [],
            observed: [...needsB, { id: "b", body }],
            decide: ({ id }) => ({ reason: "", action: id === "a" ? "keep" : undefined }),
          }),
        ),
      ).toMatchObject(missing);
      expect(
        tags(
          yield* makePlan({ scope: "partial", desired: needsB, observed: resources({ b: body }) }),
        ),
      ).toEqual(["Add a"]);
    }),
  );

  it.effect("lets an unchanged resource drop a dependency that is retired", () =>
    Effect.gen(function* () {
      const body = setting(1);
      const observed = [
        { id: "a", body, dependsOn: ["b"] },
        { id: "b", body },
      ];
      const plan = yield* makePlan({ desired: [{ id: "a", body }], observed });
      expect(tags(plan)).toEqual(["Keep a", "Retire b"]);
      expect(yield* Effect.flip(planOf({ desired: [observed[0]!], observed }))).toMatchObject({
        reason: "missing-dependency",
        ids: ["a", "b"],
      });
    }),
  );

  const Bodies = Schema.Record(
    Schema.Literals(["a", "b", "c", "d", "e"]),
    Schema.optionalKey(
      Schema.Struct({
        value: Schema.Literals([1, 2, 3]),
        tags: Schema.Array(Schema.Literals(["p", "q", "r"])),
      }),
    ),
  );
  const dependents = (bodies: typeof Bodies.Type) =>
    resources(bodies as Record<string, Setting>).map((resource, index, all) => ({
      ...resource,
      // Each depends on the one before it, so there is an order to respect.
      dependsOn: all.slice(Math.max(0, index - 1), index).map(({ id }) => id),
    }));

  it.effect.prop(
    "is deterministic, converges, and turns the observed set into the desired one",
    [Bodies, Bodies],
    ([x, y]) =>
      Effect.gen(function* () {
        const [observed, desired] = [dependents(x), dependents(y)];
        const plan = yield* makePlan({ desired, observed });
        expect(
          yield* makePlan({ desired: [...desired].reverse(), observed: [...observed].reverse() }),
        ).toEqual(plan);
        const done = new Set<string>();
        for (const action of plan.actions) {
          expect(action.dependsOn.every((id) => done.has(id))).toBe(true);
          done.add(action.id);
        }
        const result = yield* Plan.simulate(format, plan, observed);
        expect(result).toEqual(
          desired
            .map(({ id, body }) => ({ id, body }))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        );
        expect(Reconcile.isConverged(yield* makePlan({ desired, observed: result }))).toBe(true);
      }),
    { arbitrary: { runs: 1000 } },
  );
});

describe("Body.jsonPatch", () => {
  const body = Body.jsonPatch(Schema.Json);
  it.prop(
    "apply(diff(a, b), a) = b, also after serialization",
    [Schema.Json, Schema.Json],
    ([a, b]) => {
      const patch = body.differ.diff(a, b);
      const stored = Schema.decodeUnknownSync(body.patch)(
        JSON.parse(JSON.stringify(Schema.encodeSync(body.patch)(patch))),
      );
      expect(digest(body.differ.patch(a, stored))).toBe(digest(b));
    },
    { arbitrary: { runs: 500 } },
  );
});

const plan = await runFixture(
  makePlan({
    desired: resources({ a: setting(1, "x"), b: setting(2) }),
    observed: resources({ b: setting(1), c: setting(1) }),
  }),
);
layer(Digest.layerWebCrypto)("stored plans", (it) => {
  const stored = () =>
    JSON.parse(JSON.stringify(Plan.encode(format, plan))) as Record<string, unknown>;
  const reasonOf = (changes: object) =>
    Effect.map(
      Effect.flip(Plan.decode(format, { ...stored(), ...changes })),
      ({ reason }) => reason,
    );

  it.effect("round-trip through JSON", () =>
    Effect.gen(function* () {
      expect(yield* Plan.decode(format, stored())).toEqual(plan);
    }),
  );

  it.effect("are rejected if edited, extended, or made by something else", () =>
    Effect.gen(function* () {
      expect(yield* reasonOf({ basis: "snapshot-2" })).toBe("digest-mismatch");
      expect(yield* reasonOf({ actions: [] })).toBe("digest-mismatch");
      expect(yield* reasonOf({ version: 2 })).toBe("unsupported-version");
      expect(yield* reasonOf({ differ: "keyed-array" })).toBe("differ-mismatch");
      expect(yield* reasonOf({ extra: true })).toBe("schema");
      expect((yield* Effect.flip(Plan.decode(format, null))).reason).toBe("schema");
    }),
  );

  it.effect("refuse to simulate against changed resources", () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          Plan.simulate(format, plan, resources({ b: setting(9), c: setting(1) })),
        ),
      ).toMatchObject({
        _tag: "DriftError",
        drift: [{ id: "b", reason: "digest", expected: digest(setting(1)) }],
      });
    }),
  );

  it.effect("carry keyed-array patches", () =>
    Effect.gen(function* () {
      const Column = Schema.Struct({ name: Schema.String, width: Schema.Number });
      const keyed = Plan.format({
        body: Body.keyedArray({ item: Column, key: ({ name }) => name }),
        reason: Schema.Null,
        digest: customDigest,
      });
      const observed = [
        {
          id: "table",
          body: [
            { name: "a", width: 1 },
            { name: "b", width: 1 },
          ],
        },
      ];
      const desired = [{ id: "table", body: [{ name: "c", width: 1 }, ...observed[0]!.body] }];
      const made = yield* Reconcile.plan(keyed, {
        basis: "",
        desired,
        observed,
        decide: () => ({ reason: null }),
      });
      const read = yield* Plan.decode(keyed, Plan.encode(keyed, made));
      const [action] = read.actions;
      const expected: KeyedArray.Patch = [
        { op: "add", key: "c", follows: null, value: { name: "c", width: 1 } },
      ];
      expect(action).toMatchObject({ _tag: "Change", patch: expected });
      expect(yield* Plan.simulate(keyed, read, observed)).toEqual(desired);
    }),
  );

  it.effect("report bodies the differ cannot handle", () =>
    Effect.gen(function* () {
      const keyed = Plan.format({
        body: Body.keyedArray({ item: Schema.String, key: (item) => item }),
        reason: Schema.Null,
        digest: customDigest,
      });
      expect(
        yield* Effect.flip(
          Reconcile.plan(keyed, {
            basis: "",
            desired: [{ id: "list", body: ["a", "a"] }],
            observed: [{ id: "list", body: [] }],
            decide: () => ({ reason: null }),
          }),
        ),
      ).toMatchObject({ _tag: "BodyError", reason: "diff", id: "list" });
    }),
  );
});
