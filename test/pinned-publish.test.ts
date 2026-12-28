import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import {
  Adoption,
  AdoptionStore,
  Body,
  Digest,
  Plan,
  Target,
  VersionChange,
} from "../src/index.js";
import { customDigest, digest, makeTarget, runFixture } from "./helpers.js";

/**
 * Version 2 of a safety form is published while one worker is halfway through
 * version 1. That task stays on version 1; everyone else gets version 2.
 */
const Task = Schema.Struct({
  revision: Schema.String,
  status: Schema.Literals(["open", "in_progress"]),
  fields: Schema.Array(Schema.String),
});
type Task = typeof Task.Type;
interface Form {
  readonly revision: string;
  readonly fields: ReadonlyArray<string>;
}
interface Worker {
  readonly id: string;
}

const v0: Task = { revision: "v0", status: "in_progress", fields: ["older"] };
const v1: Form = { revision: "v1", fields: ["old"] };
const v2: Form = { revision: "v2", fields: ["new"] };
const taskFor = (form: Form): Task => ({ ...form, status: "open" });

const format = VersionChange.format({
  body: Body.jsonPatch(Task),
  input: Schema.Struct({ published: Schema.String }),
  digest: customDigest,
});
const publish = (
  workers: ReadonlyArray<string>,
  tasks: Readonly<Record<string, Task>>,
  extra?: Partial<Parameters<typeof VersionChange.plan<Form, Worker, Task, unknown, unknown>>[1]>,
) =>
  VersionChange.plan(format, {
    basis: "tx-9",
    from: { id: "safety@v1", value: v1 },
    to: { id: "safety@v2", value: v2 },
    subjects: workers.map((id) => ({ id })),
    evaluate: (form: Form) => [
      { id: "safety", body: taskFor(form), inputs: [{ published: form.revision }] },
    ],
    observed: Object.entries(tasks).map(([subject, body]) => ({
      subject,
      outcome: "safety",
      body,
    })),
    pin:
      extra?.pin ??
      (({ observed }) => (observed?.status === "in_progress" ? "already in progress" : undefined)),
    ...(extra?.decide === undefined ? {} : { decide: extra.decide }),
  });

const started: Task = { ...taskFor(v1), status: "in_progress" };
const plan = await runFixture(
  publish(["new", "started", "waiting"], { started, waiting: taskFor(v1) }),
);

layer(Digest.layerWebCrypto)("publishing v2 while a task is on v1", (it) => {
  it("pins the started task and gives v2 to the rest", () => {
    expect(plan.actions.map(({ _tag, id, reason }) => [id, _tag, reason.governedBy])).toEqual([
      ["new/safety", "Add", "safety@v2"],
      ["started/safety", "Keep", "safety@v1"],
      ["waiting/safety", "Change", "safety@v2"],
    ]);
    expect(VersionChange.trace(plan, "started/safety")).toMatchObject({
      action: "Keep",
      pinned: true,
      note: "already in progress",
      from: { version: "safety@v1", inputs: [{ published: "v1" }] },
      to: { version: "safety@v2", inputs: [{ published: "v2" }] },
    });
    expect(VersionChange.impact(plan).total).toMatchObject({ pinned: 1, subjectsAffected: 2 });
  });

  it.effect("leaves the pinned task alone when adopted", () => {
    const target = makeTarget({ "started/safety": started, "waiting/safety": taskFor(v1) });
    return Effect.gen(function* () {
      const spec = { id: "publish-v2", format, plan };
      yield* Adoption.create({ ...spec, chunkSize: 10 });
      yield* Adoption.start(spec);
      expect((yield* Adoption.run(spec)).adoption.status).toBe("completed");
      expect(target.state()).toEqual({
        "new/safety": taskFor(v2),
        "started/safety": started,
        "waiting/safety": taskFor(v2),
      });
      expect(target.requests.map(({ id }) => id)).not.toContain("started/safety");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(AdoptionStore.layerMemory, Layer.succeed(Target.Target, target.service)),
      ),
    );
  });

  it.effect("leaves a pinned task from a still older version as it is", () =>
    Effect.gen(function* () {
      const older = yield* publish(["w"], { w: v0 });
      expect(older.actions).toMatchObject([{ _tag: "Keep", before: digest(v0) }]);
    }),
  );

  it.effect("adds the old version for a pinned worker who has no task yet", () =>
    Effect.gen(function* () {
      const pinned = yield* publish(["w"], {}, { pin: () => "contract says v1" });
      expect(pinned.actions).toMatchObject([
        { _tag: "Add", body: taskFor(v1), reason: { governedBy: "safety@v1", pinned: true } },
      ]);
    }),
  );

  it.effect("can ask for a review instead of pinning", () =>
    Effect.gen(function* () {
      const review = yield* publish(
        ["started", "done"],
        { started, done: taskFor(v2) },
        {
          pin: () => undefined,
          decide: () => ({ action: "block", note: "started work needs a review" }),
        },
      );
      // The task that already matches needs no decision.
      expect(review.actions).toMatchObject([
        { id: "done/safety", _tag: "Keep" },
        {
          id: "started/safety",
          _tag: "Blocked",
          proposed: "Change",
          reason: { note: "started work needs a review" },
        },
      ]);
    }),
  );

  it.effect("keeps existing outcomes that neither version explains", () =>
    Effect.gen(function* () {
      const extra = yield* VersionChange.plan(format, {
        basis: "tx-9",
        from: { id: "1", value: v1 },
        to: { id: "2", value: v2 },
        subjects: [{ id: "w" }],
        evaluate: () => [],
        observed: [{ subject: "w", outcome: "ad-hoc", body: started }],
      });
      expect(extra.actions).toMatchObject([{ _tag: "Keep", after: null }]);
    }),
  );

  it.effect("refuses inputs that cannot be one snapshot", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(publish(["w"], { stranger: started }));
      expect(failure).toMatchObject({
        reason: "inconsistent-snapshot",
        ids: ["stranger"],
      });
      const twice = yield* Effect.flip(publish(["w", "w"], {}));
      expect(twice).toMatchObject({ reason: "duplicate-id" });
    }),
  );

  it("escapes ids so that no two outcomes share one", () => {
    expect(VersionChange.actionId("a/b", "c")).toBe("a~1b/c");
    expect(VersionChange.actionId("a", "b/c")).toBe("a/b~1c");
    expect(VersionChange.actionId("a~1b", "c")).toBe("a~01b/c");
  });

  it.effect("marks no action effective when nothing changed", () =>
    Effect.gen(function* () {
      const same = yield* publish(["w"], { w: taskFor(v2) });
      expect(same.actions.some(Plan.isEffective)).toBe(false);
    }),
  );
});
