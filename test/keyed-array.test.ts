import { describe, expect, it } from "@effect/vitest";
import { Result, Schema } from "effect";
import { Body, KeyedArray } from "../src/index.js";
import { failureOf } from "./helpers.js";

const Entry = Schema.Struct({
  id: Schema.Literals(["a", "b", "c", "d", "e", "f", "g", "h"]),
  label: Schema.Literals(["x", "y", "z"]),
  size: Schema.optionalKey(Schema.Number.pipe(Schema.check(Schema.isInt()))),
});
type Entry = typeof Entry.Type;
const options: KeyedArray.Options<Entry> = { item: Entry, key: ({ id }) => id };
const renaming = {
  ...options,
  matchRename: KeyedArray.similarItems({ ignore: ["id"], threshold: 0.5 }),
};

const list = (text: string): ReadonlyArray<Entry> =>
  [...text].map((id) => ({ id: id as Entry["id"], label: "x" }));
const diff = (a: ReadonlyArray<Entry>, b: ReadonlyArray<Entry>, using = options) =>
  Result.getOrThrow(KeyedArray.diff(using, a, b));
const uniqueById = (items: ReadonlyArray<Entry>) => [
  ...new Map(items.map((item) => [item.id, item])).values(),
];

describe("KeyedArray", () => {
  it("inserts with a single operation, wherever the item goes", () => {
    const added = { id: "d", label: "x" };
    expect(diff(list("abc"), list("adbc"))).toEqual([
      { op: "add", key: "d", follows: "a", value: added },
    ]);
    expect(diff(list("abc"), list("dabc"))).toEqual([
      { op: "add", key: "d", follows: null, value: added },
    ]);
    // The default differ rewrites everything after the insertion.
    const plain = Body.jsonPatch(Schema.Array(Entry));
    expect(plain.differ.diff(list("abc"), list("dabc")).length).toBeGreaterThan(1);
  });

  it("moves only the items that left the common order", () => {
    expect(diff(list("abcde"), list("eabcd"))).toEqual([{ op: "move", key: "e", follows: null }]);
    expect(diff(list("abcde"), list("bcdea"))).toEqual([{ op: "move", key: "a", follows: "e" }]);
  });

  it("changes an item in place with a patch relative to it", () => {
    expect(diff(list("ab"), [list("a")[0]!, { id: "b", label: "z" }])).toEqual([
      { op: "change", key: "b", patch: [{ op: "replace", path: "/label", value: "z" }] },
    ]);
  });

  it("infers a rename only when asked, and marks it as inferred", () => {
    const before: ReadonlyArray<Entry> = [{ id: "a", label: "x", size: 1 }, ...list("b")];
    const after: ReadonlyArray<Entry> = [{ id: "c", label: "x", size: 1 }, ...list("b")];
    expect(diff(before, after).map(({ op }) => op)).toEqual(["remove", "add"]);
    expect(diff(before, after, renaming)).toEqual([
      {
        op: "rename",
        key: "c",
        from: "a",
        patch: [{ op: "replace", path: "/id", value: "c" }],
        inferred: { reason: "100% of the item matches", similarity: 1 },
      },
    ]);
  });

  it("pairs the most similar items when several could be renames", () => {
    const before: ReadonlyArray<Entry> = [
      { id: "a", label: "x", size: 1 },
      { id: "b", label: "x", size: 2 },
    ];
    const after: ReadonlyArray<Entry> = [{ id: "c", label: "x", size: 2 }];
    const loose = {
      ...options,
      matchRename: KeyedArray.similarItems({ ignore: ["id"], threshold: 0.1 }),
    };
    expect(diff(before, after, loose)).toMatchObject([
      { op: "remove", key: "a" },
      { op: "rename", from: "b", key: "c" },
    ]);
  });

  it("rejects duplicate keys and patches that do not fit", () => {
    expect(failureOf(KeyedArray.diff(options, list("aa"), []))).toMatchObject({
      _tag: "KeyedArrayError",
      reason: "duplicate-key",
      key: "a",
    });
    const reasonOf = (patch: KeyedArray.Patch) =>
      failureOf(KeyedArray.apply(options, patch, list("ab"))).reason;
    expect(reasonOf([{ op: "remove", key: "z" }])).toBe("unknown-key");
    expect(reasonOf([{ op: "move", key: "a", follows: "z" }])).toBe("unknown-key");
    expect(reasonOf([{ op: "add", key: "a", follows: null, value: { id: "a", label: "x" } }])).toBe(
      "duplicate-key",
    );
    expect(reasonOf([{ op: "add", key: "c", follows: null, value: { id: "d", label: "x" } }])).toBe(
      "key-mismatch",
    );
    expect(reasonOf([{ op: "add", key: "c", follows: null, value: { id: "c" } }])).toBe(
      "invalid-item",
    );
    expect(
      reasonOf([{ op: "change", key: "a", patch: [{ op: "remove", path: "/nothing" }] }]),
    ).toBe("invalid-patch");
  });

  it.prop(
    "apply(diff(a, b), a) = b, with and without renames, and after serialization",
    [Schema.Array(Entry), Schema.Array(Entry), Schema.Array(Entry)],
    ([x, y, z]) => {
      const [a, b, c] = [uniqueById(x), uniqueById(y), uniqueById(z)];
      for (const using of [options, renaming]) {
        const differ = KeyedArray.differ(using);
        const patch = differ.diff(a, b);
        const stored = Schema.decodeUnknownSync(KeyedArray.Patch)(
          JSON.parse(JSON.stringify(Schema.encodeSync(KeyedArray.Patch)(patch))),
        );
        expect(differ.patch(a, stored)).toEqual(b);
        expect(differ.diff(a, a)).toEqual([]);
        expect(differ.patch(a, differ.combine(patch, differ.diff(b, c)))).toEqual(c);
      }
    },
    { arbitrary: { runs: 500 } },
  );
});
