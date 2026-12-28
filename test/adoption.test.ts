import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";
import type { Digest as Crypto } from "effect/crypto";
import { TestClock } from "effect/testing";
import { Adoption, AdoptionStore, Diagnostic, Digest, Target } from "../src/index.js";
import { digest, format, makePlan, makeTarget, resources, runFixture, setting } from "./helpers.js";

const observed = { b: setting(1), c: setting(1), d: setting(1) };
const desired = { a: setting(1), b: setting(2), d: setting(1), e: setting(5) };
const plan = await runFixture(
  makePlan({ desired: resources(desired), observed: resources(observed) }),
);
const spec = { id: "adoption-1", format, plan };

type Fake = ReturnType<typeof makeTarget>;
const provide =
  (target: Fake) =>
  <A, E>(
    effect: Effect.Effect<A, E, Target.Target | AdoptionStore.AdoptionStore | Crypto.Digest>,
  ) =>
    effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          AdoptionStore.layerMemory,
          Layer.succeed(Target.Target, target.service),
          Digest.layerWebCrypto,
        ),
      ),
    );
const begin = (chunkSize: number, using: Adoption.Spec<any, any, any> = spec) =>
  Effect.andThen(Adoption.create({ ...using, chunkSize }), Adoption.start(using));
const statuses = ({ items }: Adoption.Snapshot) =>
  Object.fromEntries(items.map(({ id, status }) => [id, status]));

describe("transition", () => {
  it("allows only the documented moves", () => {
    const events = AdoptionStore.Event.literals;
    const allowed = AdoptionStore.Status.literals.map((status) => [
      status,
      events.flatMap((event) => {
        const next = Adoption.transition(status, event);
        return next === undefined ? [] : [`${event}: ${next}`];
      }),
    ]);
    expect(Object.fromEntries(allowed)).toEqual({
      pending: ["start: running", "abort: aborted"],
      running: ["pause: paused", "complete: completed", "fail: failed", "abort: aborted"],
      paused: ["resume: running", "abort: aborted"],
      failed: ["resume: running", "abort: aborted"],
      completed: [],
      aborted: [],
    });
  });
});

describe("adoption", () => {
  it.effect("applies a plan in chunks and records each transition", () => {
    const target = makeTarget(observed);
    return Effect.gen(function* () {
      const created = yield* Adoption.create({ ...spec, chunkSize: 2 });
      expect(created.adoption.status).toBe("pending");
      expect(statuses(created)).toEqual({
        a: "proposed",
        b: "proposed",
        c: "proposed",
        d: "kept",
        e: "proposed",
      });
      // Nothing happens before the start.
      expect((yield* Adoption.step(spec)).progressed).toBe(false);
      expect(target.requests).toEqual([]);

      yield* Adoption.start(spec);
      yield* TestClock.adjust("1 second");
      const first = yield* Adoption.step(spec);
      expect(target.requests.map(({ action, id }) => [action, id])).toEqual([
        ["Add", "a"],
        ["Change", "b"],
      ]);
      expect(Adoption.progress(first.items)).toEqual({
        proposed: 2,
        attempted: 0,
        complete: 2,
        kept: 1,
        blocked: 0,
      });
      expect(first.adoption.status).toBe("running");

      const last = yield* Adoption.run(spec);
      expect(last.adoption).toMatchObject({
        status: "completed",
        failure: null,
        transitions: [
          { event: "start", at: 0 },
          { event: "complete", at: 1000 },
        ],
      });
      expect(target.state()).toEqual(desired);
      // Running it again changes nothing.
      expect(yield* Adoption.run(spec)).toEqual(last);
      expect(target.requests).toHaveLength(4);
    }).pipe(provide(target));
  });

  it.effect("sends the whole body, the patch, and the preconditions", () => {
    const target = makeTarget(observed);
    return Effect.gen(function* () {
      const versioned = yield* makePlan({
        desired: resources({ b: setting(2) }),
        observed: [{ id: "b", body: setting(1), version: "1" }],
      });
      const using = { ...spec, plan: versioned };
      yield* begin(1, using);
      yield* Adoption.run(using);
      expect(target.requests).toEqual([
        {
          id: "b",
          action: "Change",
          idempotencyKey: JSON.stringify([versioned.id, "b"]),
          body: setting(2),
          patch: [{ op: "replace", path: "/value", value: 2 }],
          before: digest(setting(1)),
          after: digest(setting(2)),
          expectedVersion: "1",
        },
      ]);
    }).pipe(provide(target));
  });

  it.effect("works with the in-memory target", () =>
    Effect.gen(function* () {
      yield* begin(3);
      expect((yield* Adoption.run(spec)).adoption.status).toBe("completed");
      const target = yield* Target.Target;
      expect(yield* target.observe("b")).toEqual({ body: setting(2), version: "2" });
      expect(yield* target.observe("c")).toBeNull();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          AdoptionStore.layerMemory,
          Target.layerMemory(Object.entries(observed)),
          Digest.layerWebCrypto,
        ),
      ),
    ),
  );
});

describe("drift", () => {
  it.effect("refuses to start a stale plan and reports every difference", () => {
    const target = makeTarget({ ...observed, a: setting(9), b: setting(8) });
    return Effect.gen(function* () {
      yield* Adoption.create({ ...spec, chunkSize: 1 });
      const error = yield* Effect.flip(Adoption.start(spec));
      expect(error).toMatchObject({
        _tag: "DriftError",
        planId: plan.id,
        drift: [
          { id: "a", reason: "digest", expected: null, actual: digest(setting(9)) },
          { id: "b", expected: digest(setting(1)), actual: digest(setting(8)) },
        ],
      });
      expect((yield* Adoption.get(spec.id)).adoption.status).toBe("pending");
      expect(target.requests).toEqual([]);
    }).pipe(provide(target));
  });

  it.effect("notices a new version even if the body looks the same", () => {
    const target = makeTarget({ b: setting(1) });
    target.write("b", setting(1));
    return Effect.gen(function* () {
      const using = {
        ...spec,
        plan: yield* makePlan({
          desired: resources({ b: setting(2) }),
          observed: [{ id: "b", body: setting(1), version: "1" }],
        }),
      };
      const error = yield* Effect.flip(begin(1, using));
      assert(error._tag === "DriftError");
      expect(error.drift).toEqual([{ id: "b", reason: "version", expected: "1", actual: "2" }]);
    }).pipe(provide(target));
  });

  it.effect("ignores changes to resources the plan does not touch", () => {
    const target = makeTarget({ ...observed, d: setting(7), other: setting(7) });
    return Effect.gen(function* () {
      yield* begin(9);
      expect((yield* Adoption.run(spec)).adoption.status).toBe("completed");
    }).pipe(provide(target));
  });

  it.effect("stops at a resource that changes halfway, and can go on once it is back", () => {
    const target = makeTarget(observed);
    return Effect.gen(function* () {
      yield* begin(1);
      yield* Adoption.step(spec);
      target.write("b", setting(8));
      const failed = yield* Adoption.run(spec);
      expect(failed.adoption).toMatchObject({
        status: "failed",
        failure: { reason: "drift", id: "b" },
      });
      expect(statuses(failed)).toMatchObject({ a: "complete", b: "proposed", c: "proposed" });
      expect(target.state()).toMatchObject({ b: setting(8), c: setting(1) });

      expect((yield* Effect.flip(Adoption.resume(spec)))._tag).toBe("DriftError");
      expect((yield* Adoption.get(spec.id)).adoption.status).toBe("failed");
      target.write("b", setting(1));
      expect((yield* Adoption.resume(spec)).adoption).toMatchObject({
        status: "running",
        failure: null,
      });
      expect((yield* Adoption.run(spec)).adoption.status).toBe("completed");
    }).pipe(provide(target));
  });

  it.effect("counts a change someone else already made as complete, without an attempt", () => {
    const target = makeTarget({ ...observed, a: setting(1) });
    return Effect.gen(function* () {
      yield* begin(9);
      const { items } = yield* Adoption.run(spec);
      expect(items[0]).toMatchObject({ id: "a", status: "complete", attempts: 0 });
      expect(target.requests.map(({ id }) => id)).not.toContain("a");
    }).pipe(provide(target));
  });
});

describe("pause, resume, and abort", () => {
  it.effect("pauses before the next action, even within a chunk", () => {
    const target = makeTarget(observed);
    return Effect.gen(function* () {
      const store = yield* AdoptionStore.AdoptionStore;
      target.hooks.after = ({ id }) =>
        id === "b"
          ? Adoption.pause(spec.id).pipe(
              Effect.provideService(AdoptionStore.AdoptionStore, store),
              Effect.orDie,
              Effect.asVoid,
            )
          : Effect.void;
      yield* begin(9);
      const paused = yield* Adoption.run(spec);
      expect(paused.adoption.status).toBe("paused");
      expect(statuses(paused)).toMatchObject({ b: "complete", c: "proposed", e: "proposed" });
      expect((yield* Adoption.run(spec)).adoption.status).toBe("paused");
      expect(target.requests).toHaveLength(2);

      yield* Adoption.resume(spec);
      const done = yield* Adoption.run(spec);
      expect(done.adoption.transitions.map(({ event }) => event)).toEqual([
        "start",
        "pause",
        "resume",
        "complete",
      ]);
      expect(target.state()).toEqual(desired);
      expect(target.requests).toHaveLength(4);
    }).pipe(provide(target));
  });

  it.effect("completes after a pause that came during the last action", () => {
    const target = makeTarget(observed);
    return Effect.gen(function* () {
      const store = yield* AdoptionStore.AdoptionStore;
      target.hooks.after = ({ id }) =>
        id === "e"
          ? Adoption.pause(spec.id).pipe(
              Effect.provideService(AdoptionStore.AdoptionStore, store),
              Effect.orDie,
              Effect.asVoid,
            )
          : Effect.void;
      yield* begin(9);
      expect((yield* Adoption.run(spec)).adoption.status).toBe("paused");
      yield* Adoption.resume(spec);
      expect((yield* Adoption.run(spec)).adoption.status).toBe("completed");
    }).pipe(provide(target));
  });

  it.effect("aborts for good and keeps what was applied", () => {
    const target = makeTarget(observed);
    return Effect.gen(function* () {
      yield* begin(1);
      yield* Adoption.step(spec);
      expect((yield* Adoption.abort(spec.id)).adoption.status).toBe("aborted");
      expect((yield* Adoption.run(spec)).adoption.status).toBe("aborted");
      expect(target.state()).toEqual({ ...observed, a: setting(1) });
      expect(yield* Effect.flip(Adoption.resume(spec))).toMatchObject({
        _tag: "AdoptionError",
        reason: "invalid-transition",
      });
    }).pipe(provide(target));
  });
});

describe("crashes and failures", () => {
  const cutOff = (when: "before" | "after") =>
    Effect.gen(function* () {
      const target = makeTarget(observed);
      target.hooks[when] = ({ id }) => (id === "b" ? Effect.interrupt : Effect.void);
      return yield* Effect.gen(function* () {
        yield* begin(2);
        expect(Exit.isFailure(yield* Effect.exit(Adoption.run(spec)))).toBe(true);
        const crashed = yield* Adoption.get(spec.id);
        // The store still says what was going on.
        expect(crashed.adoption.status).toBe("running");
        expect(crashed.items[1]).toMatchObject({
          id: "b",
          status: "attempted",
          attempts: 1,
          acknowledged: false,
        });
        target.hooks[when] = () => Effect.void;
        const done = yield* Adoption.run(spec);
        expect(done.adoption.status).toBe("completed");
        expect(target.state()).toEqual(desired);
        return { attempts: done.items[1]!.attempts, requests: target.requests };
      }).pipe(provide(target));
    });

  it.effect("does not repeat a change that landed just before a crash", () =>
    Effect.gen(function* () {
      const { attempts, requests } = yield* cutOff("after");
      expect(attempts).toBe(1);
      expect(requests.map(({ id }) => id)).toEqual(["a", "b", "c", "e"]);
    }),
  );

  it.effect("sends a change that did not land again, under the same idempotency key", () =>
    Effect.gen(function* () {
      const { attempts, requests } = yield* cutOff("before");
      expect(attempts).toBe(2);
      expect(requests.map(({ id }) => id)).toEqual(["a", "b", "b", "c", "e"]);
      expect(requests[1]!.idempotencyKey).toBe(requests[2]!.idempotencyKey);
    }),
  );

  it.effect("finishes a replacement that was cut off halfway", () => {
    const target = makeTarget({ b: setting(1) });
    return Effect.gen(function* () {
      const using = {
        ...spec,
        plan: yield* makePlan({
          desired: resources({ b: setting(2) }),
          observed: resources({ b: setting(1) }),
          decide: () => ({ reason: "", action: "replace" }),
        }),
      };
      yield* begin(1, using);
      target.hooks.before = ({ id }) =>
        Effect.andThen(
          Effect.sync(() => target.write(id, null)),
          Effect.interrupt,
        );
      yield* Effect.exit(Adoption.run(using));
      expect(target.state()).toEqual({});
      target.hooks.before = () => Effect.void;
      expect((yield* Adoption.run(using)).adoption.status).toBe("completed");
      expect(target.state()).toEqual({ b: setting(2) });
    }).pipe(provide(target));
  });

  it.effect("fails on a target error and retries after a resume", () => {
    const target = makeTarget(observed);
    target.hooks.before = ({ id }) =>
      id === "b" ? Effect.fail(new Diagnostic.TargetError({ message: "503" })) : Effect.void;
    return Effect.gen(function* () {
      yield* begin(9);
      const failed = yield* Adoption.run(spec);
      expect(failed.adoption).toMatchObject({
        status: "failed",
        failure: { reason: "target", id: "b", message: "503" },
      });
      expect(failed.items[1]).toMatchObject({ status: "attempted", error: "503" });
      expect(statuses(failed)).toMatchObject({ c: "proposed" });

      target.hooks.before = () => Effect.void;
      yield* Adoption.resume(spec);
      const done = yield* Adoption.run(spec);
      expect(done.adoption.status).toBe("completed");
      expect(done.items[1]).toMatchObject({ status: "complete", attempts: 2, error: null });
    }).pipe(provide(target));
  });
});

describe("proposed, attempted, and complete", () => {
  it.effect("waits for a change to be observed before calling it complete", () => {
    const target = makeTarget({});
    target.hooks.defer = true;
    const body = setting(1);
    return Effect.gen(function* () {
      const using = {
        ...spec,
        plan: yield* makePlan({
          observed: [],
          desired: [
            { id: "a", body },
            { id: "b", body },
            { id: "c", body, dependsOn: ["a"] },
          ],
        }),
      };
      yield* begin(1, using);
      const waiting = yield* Adoption.run(using);
      // Accepted is not done: the adoption is still running, and "c" has not been sent.
      expect(waiting.adoption.status).toBe("running");
      expect(statuses(waiting)).toEqual({ a: "attempted", b: "attempted", c: "proposed" });
      expect(waiting.items[0]).toMatchObject({ acknowledged: true });
      expect((yield* Adoption.step(using)).progressed).toBe(false);
      expect(target.requests).toHaveLength(2);

      target.hooks.defer = false;
      target.write("a", body);
      expect(statuses(yield* Adoption.run(using))).toEqual({
        a: "complete",
        b: "attempted",
        c: "complete",
      });
      target.write("b", body);
      expect((yield* Adoption.run(using)).adoption.status).toBe("completed");
      expect(target.requests.map(({ id }) => id)).toEqual(["a", "b", "c"]);
    }).pipe(provide(target));
  });

  it.effect("fails if something other than the change shows up", () => {
    const target = makeTarget({});
    target.hooks.defer = true;
    target.hooks.after = ({ id }) => Effect.sync(() => target.write(id, setting(99)));
    return Effect.gen(function* () {
      const using = {
        ...spec,
        plan: yield* makePlan({ observed: [], desired: resources({ a: setting(1) }) }),
      };
      yield* begin(1, using);
      const { adoption, items } = yield* Adoption.run(using);
      expect(adoption.failure).toMatchObject({ reason: "drift", id: "a" });
      expect(items[0]).toMatchObject({ status: "attempted" });
    }).pipe(provide(target));
  });
});

describe("create", () => {
  const reasonOf = <A>(
    effect: Effect.Effect<A, unknown, AdoptionStore.AdoptionStore | Crypto.Digest>,
  ) => Effect.map(Effect.flip(effect), (error) => (error as Diagnostic.AdoptionError).reason);

  it.effect("rejects what it cannot carry out", () =>
    Effect.gen(function* () {
      expect(yield* reasonOf(Adoption.create({ ...spec, chunkSize: 0 }))).toBe(
        "invalid-chunk-size",
      );
      expect(yield* reasonOf(Adoption.get("nothing"))).toBe("not-found");
      const edited: typeof plan = { ...plan, actions: plan.actions.slice(1) };
      expect(yield* reasonOf(Adoption.create({ ...spec, plan: edited, chunkSize: 1 }))).toBe(
        "invalid-plan",
      );
      yield* Adoption.create({ ...spec, chunkSize: 1 });
      expect(yield* reasonOf(Adoption.create({ ...spec, chunkSize: 1 }))).toBe("already-exists");
      const other = yield* makePlan({ desired: [], observed: [] });
      expect(
        yield* reasonOf(
          Adoption.start({ ...spec, plan: other }).pipe(Effect.provide(Target.layerMemory())),
        ),
      ).toBe("wrong-plan");
    }).pipe(Effect.provide(Layer.merge(AdoptionStore.layerMemory, Digest.layerWebCrypto))),
  );

  it.effect("leaves out blocked actions and their dependents only when allowed", () => {
    const body = setting(1);
    const target = makeTarget({});
    return Effect.gen(function* () {
      const using = {
        ...spec,
        plan: yield* makePlan({
          observed: [],
          desired: [
            { id: "a", body },
            { id: "b", body },
            { id: "c", body, dependsOn: ["a"] },
          ],
          decide: ({ id }) => ({ reason: "", action: id === "a" ? "block" : undefined }),
        }),
      };
      expect(yield* reasonOf(Adoption.create({ ...using, chunkSize: 1 }))).toBe("plan-blocked");
      yield* Adoption.create({ ...using, chunkSize: 1, allowBlocked: true });
      yield* Adoption.start(using);
      const done = yield* Adoption.run(using);
      expect(done.adoption.status).toBe("completed");
      expect(statuses(done)).toEqual({ a: "blocked", b: "complete", c: "blocked" });
      expect(target.state()).toEqual({ b: body });
    }).pipe(provide(target));
  });

  it.effect("fails with a conflict when another runner changes the same item", () => {
    const target = makeTarget(observed);
    return Effect.gen(function* () {
      const store = yield* AdoptionStore.AdoptionStore;
      yield* begin(1);
      target.hooks.after = () =>
        Effect.gen(function* () {
          const [item] = yield* store.items(spec.id);
          yield* store.updateItem(spec.id, { ...item!, revision: item!.revision + 1 });
        }).pipe(Effect.orDie);
      expect(
        yield* reasonOf(
          Adoption.run(spec).pipe(Effect.provideService(Target.Target, target.service)),
        ),
      ).toBe("conflict");
    }).pipe(provide(target));
  });
});
