import { type Differ, JsonPatch, Result, Schema } from "effect";
import { compare } from "./internal/canonical.js";
import { JsonPatchSchema } from "./internal/jsonPatch.js";
import * as KeyedArray from "./KeyedArray.js";
import { KeyedArrayError } from "./KeyedArray.js";

/**
 * A keyed array inside an object, and the keyed arrays inside each of its
 * items. Items are read as JSON, after the body's schema has encoded them.
 */
export interface ArraySpec {
  /** An item's stable identity. It must be unique within its array. */
  readonly key: (item: Schema.Json) => string;
  /** Turns on rename inference for this array. See `KeyedArray.Options`. */
  readonly matchRename?: KeyedArray.RenameMatcher<Schema.Json> | undefined;
  /** Keyed arrays inside each item, by JSON Pointer relative to the item. */
  readonly arrays?: Arrays | undefined;
}

/**
 * Where the keyed arrays of an object are, by JSON Pointer (RFC 6901) relative
 * to the object, such as `/items` or `/layout/columns`. A pointer passes through
 * objects only. Where the value is not an array, it is compared as plain JSON.
 */
export type Arrays = Readonly<Record<string, ArraySpec>>;

/** Reads an item's key from a string property. */
export const property =
  (name: string) =>
  (item: Schema.Json): string => {
    const value = isRecord(item) ? item[name] : undefined;
    if (typeof value !== "string") {
      throw new KeyedArrayError({
        reason: "invalid-item",
        message: `An item has no string property ${JSON.stringify(name)} to use as its key`,
      });
    }
    return value;
  };

/**
 * One step of a patch. Steps apply in sequence.
 *
 * - `patch` is a JSON Patch for everything outside the keyed arrays. In the
 *   document it applies to, each keyed array is an empty array.
 * - `array` holds the operations for one keyed array. Its `path` alternates
 *   pointers and item keys: `["/pages", "p1", "/rows"]` is the `/rows` array of
 *   the item `p1` of `/pages`. A `change` or `rename` in it describes the item
 *   outside the item's own keyed arrays, which have their own steps.
 */
export const Step = Schema.Union([
  Schema.Struct({ op: Schema.Literal("patch"), patch: JsonPatchSchema }),
  Schema.Struct({
    op: Schema.Literal("array"),
    path: Schema.Array(Schema.String),
    operations: KeyedArray.Patch,
  }),
]);
export type Step = typeof Step.Type;

export const Patch = Schema.Array(Step);
export type Patch = typeof Patch.Type;

type JsonRecord = { readonly [name: string]: Schema.Json };

const isRecord = (value: Schema.Json | undefined): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isArray = (value: Schema.Json | undefined): value is ReadonlyArray<Schema.Json> =>
  Array.isArray(value);

const segmentsOf = (pointer: string): Result.Result<ReadonlyArray<string>, KeyedArrayError> =>
  pointer.startsWith("/")
    ? Result.succeed(
        pointer
          .slice(1)
          .split("/")
          .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~")),
      )
    : Result.fail(
        new KeyedArrayError({
          reason: "unknown-path",
          message: `${JSON.stringify(pointer)} is not a JSON Pointer to a property`,
        }),
      );

const getAt = (value: Schema.Json, segments: ReadonlyArray<string>): Schema.Json | undefined => {
  let current: Schema.Json | undefined = value;
  for (const segment of segments) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
};

/** Sets a value that `getAt` found, so every object on the way exists. */
const setAt = (
  value: Schema.Json,
  segments: ReadonlyArray<string>,
  next: Schema.Json,
): Schema.Json => {
  const [head, ...rest] = segments;
  if (head === undefined || !isRecord(value)) return next;
  return { ...value, [head]: setAt(value[head]!, rest, next) };
};

interface Located {
  readonly pointer: string;
  readonly segments: ReadonlyArray<string>;
  readonly spec: ArraySpec;
}

const locate = (arrays: Arrays): Result.Result<ReadonlyArray<Located>, KeyedArrayError> =>
  Result.gen(function* () {
    const out: Array<Located> = [];
    for (const pointer of Object.keys(arrays).sort(compare)) {
      out.push({ pointer, segments: yield* segmentsOf(pointer), spec: arrays[pointer]! });
    }
    return out;
  });

/** The value with each of its keyed arrays emptied. */
const shallow = (located: ReadonlyArray<Located>, value: Schema.Json): Schema.Json => {
  let out = value;
  for (const { segments } of located) {
    if (isArray(getAt(out, segments))) out = setAt(out, segments, []);
  }
  return out;
};

const entriesOf = (
  spec: ArraySpec,
  items: ReadonlyArray<Schema.Json>,
): Result.Result<Map<string, KeyedArray.Entry<Schema.Json>>, KeyedArrayError> => {
  const entries = new Map<string, KeyedArray.Entry<Schema.Json>>();
  for (const item of items) {
    const key = keyOf(spec, item);
    if (Result.isFailure(key)) return Result.fail(key.failure);
    if (entries.has(key.success)) return Result.fail(KeyedArray.duplicate(key.success));
    entries.set(key.success, { key: key.success, item, json: item });
  }
  return Result.succeed(entries);
};

const keyOf = (spec: ArraySpec, item: Schema.Json): Result.Result<string, KeyedArrayError> =>
  Result.try({
    try: () => spec.key(item),
    catch: (cause) =>
      cause instanceof KeyedArrayError
        ? cause
        : new KeyedArrayError({
            reason: "invalid-item",
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
  });

const diffArrays = (
  arrays: Arrays,
  oldValue: Schema.Json | undefined,
  newValue: Schema.Json,
  path: ReadonlyArray<string>,
  out: Array<Step>,
): Result.Result<void, KeyedArrayError> =>
  Result.gen(function* () {
    for (const { pointer, segments, spec } of yield* locate(arrays)) {
      const newItems = getAt(newValue, segments);
      if (!isArray(newItems)) continue;
      const oldItems = oldValue === undefined ? undefined : getAt(oldValue, segments);
      const before = yield* entriesOf(spec, isArray(oldItems) ? oldItems : []);
      const after = yield* entriesOf(spec, newItems);
      const inner = yield* locate(spec.arrays ?? {});
      const operations = KeyedArray.diffEntries(before, after, spec.matchRename, (json) =>
        shallow(inner, json),
      );
      const here = [...path, pointer];
      if (operations.length > 0) out.push({ op: "array", path: here, operations });
      if (inner.length === 0) continue;
      const renamedFrom = new Map(
        operations.flatMap((operation) =>
          operation.op === "rename" ? [[operation.key, operation.from] as const] : [],
        ),
      );
      for (const [key, entry] of after) {
        const old = before.get(renamedFrom.get(key) ?? key);
        // A new item is added whole, with its own arrays inside it.
        if (old === undefined) continue;
        yield* diffArrays(spec.arrays ?? {}, old.json, entry.json, [...here, key], out);
      }
    }
  });

/**
 * The steps that turn one JSON value into another. Inserting an item into a
 * keyed array, at any depth, is one `add` in one step.
 */
export const diff = (
  arrays: Arrays,
  oldValue: Schema.Json,
  newValue: Schema.Json,
): Result.Result<Patch, KeyedArrayError> =>
  Result.gen(function* () {
    const located = yield* locate(arrays);
    const out: Array<Step> = [];
    const patch = JsonPatch.get(shallow(located, oldValue), shallow(located, newValue));
    if (patch.length > 0) out.push({ op: "patch", patch });
    yield* diffArrays(arrays, oldValue, newValue, [], out);
    return out;
  });

/**
 * Applies a JSON Patch outside the keyed arrays. A keyed array the patch leaves
 * in place keeps its items; one the patch creates starts empty.
 */
const patchShallow = (
  located: ReadonlyArray<Located>,
  value: Schema.Json,
  patch: JsonPatch.JsonPatch,
  onError: (cause: unknown) => KeyedArrayError,
): Result.Result<Schema.Json, KeyedArrayError> =>
  Result.map(
    Result.try({ try: () => JsonPatch.apply(patch, shallow(located, value)), catch: onError }),
    (patched) => {
      let out = patched;
      for (const { segments } of located) {
        if (!isArray(getAt(out, segments))) continue;
        const kept = getAt(value, segments);
        out = setAt(out, segments, isArray(kept) ? kept : []);
      }
      return out;
    },
  );

const unknownPath = (path: ReadonlyArray<string>, message: string) =>
  new KeyedArrayError({
    reason: "unknown-path",
    message: `${message} at ${JSON.stringify(path)}`,
  });

const applyOperations = (
  spec: ArraySpec,
  items: ReadonlyArray<Schema.Json>,
  operations: KeyedArray.Patch,
): Result.Result<ReadonlyArray<Schema.Json>, KeyedArrayError> =>
  Result.gen(function* () {
    const inner = yield* locate(spec.arrays ?? {});
    const entries = [...(yield* entriesOf(spec, items)).values()];
    const next = yield* KeyedArray.applyEntries(entries, operations, {
      entryOf: (key, json) =>
        Result.flatMap(keyOf(spec, json), (actual) =>
          actual === key
            ? Result.succeed({ key, item: json, json })
            : Result.fail(KeyedArray.keyMismatch(key, actual)),
        ),
      patchItem: (key, json, patch) =>
        patchShallow(inner, json, patch, (cause) => KeyedArray.invalidPatch(key, cause)),
    });
    return next.map(({ json }) => json);
  });

const applyAt = (
  arrays: Arrays,
  value: Schema.Json,
  path: ReadonlyArray<string>,
  whole: ReadonlyArray<string>,
  operations: KeyedArray.Patch,
): Result.Result<Schema.Json, KeyedArrayError> =>
  Result.gen(function* () {
    const [pointer, key, ...deeper] = path;
    const spec = pointer === undefined ? undefined : arrays[pointer];
    if (pointer === undefined || spec === undefined) {
      return yield* Result.fail(unknownPath(whole, "No keyed array is declared"));
    }
    const segments = yield* segmentsOf(pointer);
    const items = getAt(value, segments);
    if (!isArray(items)) return yield* Result.fail(unknownPath(whole, "There is no array"));
    if (key === undefined) {
      return setAt(value, segments, yield* applyOperations(spec, items, operations));
    }
    const keys = yield* Result.all(items.map((item) => keyOf(spec, item)));
    const index = keys.indexOf(key);
    if (index === -1) {
      return yield* Result.fail(unknownPath(whole, `No item has the key ${JSON.stringify(key)}`));
    }
    const item = yield* applyAt(spec.arrays ?? {}, items[index]!, deeper, whole, operations);
    return setAt(
      value,
      segments,
      items.map((existing, at) => (at === index ? item : existing)),
    );
  });

/** Applies steps in sequence, failing if one names an array or a key that is not there. */
export const apply = (
  arrays: Arrays,
  patch: Patch,
  value: Schema.Json,
): Result.Result<Schema.Json, KeyedArrayError> =>
  Result.gen(function* () {
    const located = yield* locate(arrays);
    let out = value;
    for (const step of patch) {
      out =
        step.op === "patch"
          ? yield* patchShallow(
              located,
              out,
              step.patch,
              (cause) =>
                new KeyedArrayError({
                  reason: "invalid-patch",
                  message: "The patch does not fit the value outside its keyed arrays",
                  cause,
                }),
            )
          : yield* applyAt(arrays, out, step.path, step.path, step.operations);
    }
    return out;
  });

export interface Options<A> {
  readonly schema: Schema.ConstraintCodec<A, unknown>;
  readonly arrays: Arrays;
}

/**
 * {@link diff} and {@link apply} as an Effect `Differ` over a typed value. A
 * `Differ` has no error channel, so this one throws.
 */
export const differ = <A>(options: Options<A>): Differ.Differ<A, Patch> => {
  const codec = Schema.toCodecJson(options.schema);
  const encode = Schema.encodeSync(codec);
  const decode = Schema.decodeUnknownSync(codec);
  return {
    empty: [],
    diff: (oldValue, newValue) =>
      Result.getOrThrow(diff(options.arrays, encode(oldValue), encode(newValue))),
    combine: (first, second) => [...first, ...second],
    patch: (oldValue, patch) =>
      decode(Result.getOrThrow(apply(options.arrays, patch, encode(oldValue)))),
  };
};
