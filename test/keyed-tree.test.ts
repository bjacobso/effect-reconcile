import { describe, expect, it } from "@effect/vitest";
import { Effect, Result, Schema } from "effect";
import { Body, Digest, KeyedArray, KeyedTree, Plan, Reconcile } from "../src/index.js";
import { failureOf } from "./helpers.js";

const Cell = Schema.Struct({ id: Schema.String, text: Schema.String });
const Row = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  cells: Schema.Array(Cell),
});
const Sheet = Schema.Struct({
  name: Schema.String,
  layout: Schema.Struct({ wide: Schema.Boolean, rows: Schema.Array(Row) }),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
});
type Sheet = typeof Sheet.Type;

const arrays: KeyedTree.Arrays = {
  "/layout/rows": {
    key: KeyedTree.property("id"),
    arrays: { "/cells": { key: KeyedTree.property("id") } },
  },
};

const cell = (id: string, text = id) => ({ id, text });
const row = (id: string, cells: string, title = id) => ({
  id,
  title,
  cells: [...cells].map((c) => cell(`${id}${c}`)),
});
const sheet = (rows: ReadonlyArray<typeof Row.Type>, name = "s", wide = false): Sheet => ({
  name,
  layout: { wide, rows },
});

const diff = (a: Sheet, b: Sheet, using = arrays) => Result.getOrThrow(KeyedTree.diff(using, a, b));
const roundTrip = (a: Sheet, b: Sheet, using = arrays) =>
  Result.getOrThrow(KeyedTree.apply(using, diff(a, b, using), a));

describe("KeyedTree", () => {
  it("inserts a nested item with one operation in one step", () => {
    const a = sheet([row("r1", "ab"), row("r2", "ab")]);
    const b = sheet([
      row("r1", "ab"),
      { ...row("r2", "ab"), cells: [cell("r2x"), cell("r2a"), cell("r2b")] },
    ]);
    expect(diff(a, b)).toEqual([
      {
        op: "array",
        path: ["/layout/rows", "r2", "/cells"],
        operations: [{ op: "add", key: "r2x", follows: null, value: cell("r2x") }],
      },
    ]);
    // The plain differ rewrites every cell after the insertion.
    expect(Body.jsonPatch(Sheet).differ.diff(a, b).length).toBeGreaterThan(1);
  });

  it("keeps changes outside the arrays in a patch step", () => {
    const a = sheet([row("r1", "a")]);
    const b = sheet([row("r1", "a")], "renamed", true);
    expect(diff(a, b)).toEqual([
      {
        op: "patch",
        patch: [
          { op: "replace", path: "/layout/wide", value: true },
          { op: "replace", path: "/name", value: "renamed" },
        ],
      },
    ]);
    expect(roundTrip(a, b)).toEqual(b);
  });

  it("describes a changed item without its own keyed arrays", () => {
    const a = sheet([row("r1", "ab")]);
    const b = sheet([{ id: "r1", title: "new", cells: [cell("r1a", "edited"), cell("r1b")] }]);
    expect(diff(a, b)).toEqual([
      {
        op: "array",
        path: ["/layout/rows"],
        operations: [
          { op: "change", key: "r1", patch: [{ op: "replace", path: "/title", value: "new" }] },
        ],
      },
      {
        op: "array",
        path: ["/layout/rows", "r1", "/cells"],
        operations: [
          { op: "change", key: "r1a", patch: [{ op: "replace", path: "/text", value: "edited" }] },
        ],
      },
    ]);
    expect(roundTrip(a, b)).toEqual(b);
  });

  it("adds a new item whole, and follows a renamed item into its arrays", () => {
    const renaming: KeyedTree.Arrays = {
      "/layout/rows": {
        ...arrays["/layout/rows"]!,
        matchRename: (before, after) =>
          (before as typeof Row.Type).title === (after as typeof Row.Type).title
            ? { reason: "same title", similarity: 1 }
            : undefined,
      },
    };
    const a = sheet([{ id: "r1", title: "t", cells: [cell("c1"), cell("c2")] }]);
    const b = sheet([
      { id: "r9", title: "t", cells: [cell("c1"), cell("c3"), cell("c2")] },
      row("r2", "ab"),
    ]);
    const patch = diff(a, b, renaming);
    expect(patch.map((step) => (step.op === "array" ? step.path : step.op))).toEqual([
      ["/layout/rows"],
      ["/layout/rows", "r9", "/cells"],
    ]);
    expect(patch[0]).toMatchObject({
      operations: [
        { op: "rename", key: "r9", from: "r1", patch: [{ path: "/id", value: "r9" }] },
        { op: "add", key: "r2", value: row("r2", "ab") },
      ],
    });
    expect(roundTrip(a, b, renaming)).toEqual(b);
  });

  it("handles an array that appears, disappears, or stops being an array", () => {
    const tagged: KeyedTree.Arrays = { ...arrays, "/tags": { key: (item) => String(item) } };
    const without = sheet([row("r1", "a")]);
    const withTags = { ...without, tags: ["x", "y"] };
    expect(diff(without, withTags, tagged)).toEqual([
      { op: "patch", patch: [{ op: "add", path: "/tags", value: [] }] },
      {
        op: "array",
        path: ["/tags"],
        operations: [
          { op: "add", key: "x", follows: null, value: "x" },
          { op: "add", key: "y", follows: "x", value: "y" },
        ],
      },
    ]);
    expect(roundTrip(without, withTags, tagged)).toEqual(withTags);
    expect(roundTrip(withTags, without, tagged)).toEqual(without);
    expect(roundTrip(withTags, { ...without, tags: [] }, tagged)).toEqual({ ...without, tags: [] });

    const loose = { "/value": { key: KeyedTree.property("id") } } satisfies KeyedTree.Arrays;
    const asArray = { value: [{ id: "a" }] };
    const asText = { value: "none" };
    for (const [a, b] of [
      [asArray, asText],
      [asText, asArray],
    ] as const) {
      const patch = Result.getOrThrow(KeyedTree.diff(loose, a, b));
      expect(Result.getOrThrow(KeyedTree.apply(loose, patch, a))).toEqual(b);
    }
  });

  it("turns any tree into any other", () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const pick = (letters: string) =>
      [...letters].filter(() => random(2) === 0).sort(() => random(3) - 1);
    const randomSheet = (): Sheet => ({
      name: `n${random(3)}`,
      layout: {
        wide: random(2) === 0,
        rows: pick("abcdef").map((id) => ({
          id,
          title: `t${random(3)}`,
          cells: pick("uvwxyz").map((c) => cell(c, `x${random(3)}`)),
        })),
      },
      ...(random(3) === 0 ? {} : { tags: pick("pqr") }),
    });
    const tagged: KeyedTree.Arrays = { ...arrays, "/tags": { key: (item) => String(item) } };
    for (let i = 0; i < 300; i++) {
      const a = randomSheet();
      const b = randomSheet();
      expect(roundTrip(a, b, tagged)).toEqual(b);
      expect(diff(a, a, tagged)).toEqual([]);
    }
  });

  it("fails on duplicate keys, a missing key property, and a path that is not there", () => {
    const twice = sheet([row("r1", "a"), row("r1", "b")]);
    expect(failureOf(KeyedTree.diff(arrays, sheet([]), twice))).toMatchObject({
      _tag: "KeyedArrayError",
      reason: "duplicate-key",
      key: "r1",
    });
    expect(
      failureOf(
        KeyedTree.diff({ "/items": { key: KeyedTree.property("id") } }, {}, { items: [1] }),
      ),
    ).toMatchObject({ reason: "invalid-item" });
    expect(failureOf(KeyedTree.diff({ items: { key: String } }, {}, {}))).toMatchObject({
      reason: "unknown-path",
    });
    const patch: KeyedTree.Patch = [
      { op: "array", path: ["/layout/rows", "gone", "/cells"], operations: [] },
    ];
    expect(failureOf(KeyedTree.apply(arrays, patch, sheet([row("r1", "a")])))).toMatchObject({
      reason: "unknown-path",
    });
    expect(
      failureOf(
        KeyedTree.apply(
          arrays,
          [{ op: "array", path: ["/layout/rows"], operations: [{ op: "remove", key: "nope" }] }],
          sheet([]),
        ),
      ),
    ).toBeInstanceOf(KeyedArray.KeyedArrayError);
  });

  it.effect(
    "is a plan body: the change survives encoding and applies to the observed resource",
    () =>
      Effect.gen(function* () {
        const format = Plan.format({
          body: Body.keyedTree({ schema: Sheet, arrays }),
          reason: Schema.String,
        });
        const before = sheet([row("r1", "ab")]);
        const after = sheet([
          { ...row("r1", "ab"), cells: [cell("r1a"), cell("r1new"), cell("r1b")] },
        ]);
        const plan = yield* Reconcile.plan(format, {
          basis: "b1",
          desired: [{ id: "sheet", body: after }],
          observed: [{ id: "sheet", body: before }],
          decide: ({ _tag }) => ({ reason: _tag }),
        });
        const decoded = yield* Plan.decode(format, Plan.encode(format, plan));
        const [action] = decoded.actions;
        expect(decoded.differ).toBe("keyed-tree");
        expect(action).toMatchObject({
          _tag: "Change",
          patch: [{ op: "array", path: ["/layout/rows", "r1", "/cells"] }],
        });
        const simulated = yield* Plan.simulate(format, decoded, [{ id: "sheet", body: before }]);
        expect(simulated).toEqual([{ id: "sheet", body: after }]);
      }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});
