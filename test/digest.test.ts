import { createHash } from "node:crypto";
import { describe, expect, it, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { Adoption, AdoptionStore, Body, Digest, Plan, Reconcile, Target } from "../src/index.js";

const reference = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

layer(Digest.layerWebCrypto)("Digest.sha256", (it) => {
  it.effect("matches the FIPS 180-4 examples", () =>
    Effect.gen(function* () {
      // "abc" and the empty message, through canonical JSON of a string would add quotes,
      // so these go through `fromTextHash`'s contract: the hash of the canonical text.
      expect(yield* Digest.sha256("abc")).toBe(reference('"abc"'));
      expect(yield* Digest.sha256({})).toBe(reference("{}"));
      expect(reference("abc")).toBe(
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      );
    }),
  );

  it.effect("agrees with the platform hash at every padding boundary and beyond one block", () =>
    Effect.gen(function* () {
      for (let length = 0; length < 200; length++) {
        const value = "é".repeat(length % 7) + "a".repeat(length);
        expect(yield* Digest.sha256(value)).toBe(reference(JSON.stringify(value)));
      }
      const large = { items: Array.from({ length: 5000 }, (_, i) => ({ i, text: `値${i}` })) };
      expect(yield* Digest.sha256(large)).toBe(reference(Digest.canonicalJson(large)));
    }),
  );

  it.effect("ignores object key order", () =>
    Effect.gen(function* () {
      expect(yield* Digest.sha256({ a: 1, b: [true, null] })).toBe(
        yield* Digest.sha256({ b: [true, null], a: 1 }),
      );
    }),
  );

  it.effect("is the default digest of a plan", () =>
    Effect.gen(function* () {
      const format = Plan.format({ body: Body.jsonPatch(Schema.Number), reason: Schema.String });
      const plan = yield* Reconcile.plan(format, {
        basis: "b",
        desired: [{ id: "x", body: 2 }],
        observed: [{ id: "x", body: 1 }],
        decide: ({ _tag }) => ({ reason: _tag }),
      });
      expect(plan.actions[0]).toMatchObject({ before: reference("1"), after: reference("2") });
    }),
  );

  it.effect("carries a plan from storage to completion", () =>
    Effect.gen(function* () {
      const format = Plan.format({ body: Body.jsonPatch(Schema.Number), reason: Schema.String });
      const observed = Array.from({ length: 50 }, (_, i) => ({ id: `r${i}`, body: i }));
      const desired = observed.map(({ id, body }) => ({ id, body: body * 2 }));
      const made = yield* Reconcile.plan(format, {
        basis: "b",
        desired,
        observed,
        decide: ({ _tag }) => ({ reason: _tag }),
      });
      const { id, ...content } = Plan.encode(format, made) as Schema.JsonObject;
      expect(id).toBe(reference(Digest.canonicalJson(content)));
      for (const action of made.actions) {
        const index = Number(action.id.slice(1));
        expect(action).toMatchObject({
          before: reference(String(index)),
          after: reference(String(index * 2)),
        });
      }
      const plan = yield* Plan.decode(format, Plan.encode(format, made));
      const byId = (a: { readonly id: string }, b: { readonly id: string }) =>
        a.id < b.id ? -1 : 1;
      expect(yield* Plan.simulate(format, plan, observed)).toEqual([...desired].sort(byId));

      const spec = { id: "adoption-1", format, plan };
      yield* Effect.gen(function* () {
        yield* Adoption.create({ ...spec, chunkSize: 100 });
        yield* Adoption.start(spec);
        expect((yield* Adoption.run(spec)).adoption.status).toBe("completed");
      }).pipe(
        Effect.provide(
          Layer.merge(
            AdoptionStore.layerMemory,
            Target.layerMemory(observed.map(({ id, body }) => [id, body])),
          ),
        ),
      );
    }),
  );
});

describe("custom digests", () => {
  // No layer is provided here, so these check that none is needed.
  it.effect("can be a synchronous hash of text", () =>
    Effect.gen(function* () {
      const digest = Digest.fromTextHash((text) => `sync:${text}`);
      expect(yield* digest({ b: 1, a: 2 })).toBe('sync:{"a":2,"b":1}');
    }),
  );

  it.effect("can be an effect", () =>
    Effect.gen(function* () {
      const digest = Digest.fromTextHashEffect((text) => Effect.succeed(`effect:${text}`));
      expect(yield* digest({ b: 1, a: 2 })).toBe('effect:{"a":2,"b":1}');
    }),
  );
});

layer(Digest.layerWebCrypto)("plans with a digest that takes time", (it) => {
  it.effect("keep their order and report the first bad body by id", () =>
    Effect.gen(function* () {
      // Later resources are ready first.
      const digest = Digest.fromTextHashEffect((text) =>
        Effect.promise(async () => {
          for (let i = Number(text); i < 10; i++) await Promise.resolve();
          return text;
        }),
      );
      const format = Plan.format({
        body: Body.jsonPatch(Schema.Number.pipe(Schema.check(Schema.isLessThan(10)))),
        reason: Schema.String,
        digest,
      });
      const planOf = (bodies: ReadonlyArray<number>) =>
        Reconcile.plan(format, {
          basis: "b",
          desired: bodies.map((body, i) => ({ id: `r${i}`, body })),
          observed: [],
          decide: ({ _tag }) => ({ reason: _tag }),
        });
      const { actions } = yield* planOf([0, 1, 2, 3]);
      expect(actions.map(({ id, after }) => [id, after])).toEqual([
        ["r0", "0"],
        ["r1", "1"],
        ["r2", "2"],
        ["r3", "3"],
      ]);
      expect(yield* Effect.flip(planOf([0, 10, 11]))).toMatchObject({
        _tag: "BodyError",
        id: "r1",
      });
    }),
  );
});
