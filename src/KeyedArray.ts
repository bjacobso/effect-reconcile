import { Data, type Differ, JsonPatch, Result, Schema } from "effect";
import { canonicalText } from "./internal/canonical.js";
import { JsonPatchSchema } from "./internal/jsonPatch.js";

/** Two items share a key, an item does not fit its schema, or a patch does not fit the array. */
export class KeyedArrayError extends Data.TaggedError("KeyedArrayError")<{
  readonly reason:
    | "duplicate-key"
    | "invalid-item"
    | "unknown-key"
    | "unknown-path"
    | "key-mismatch"
    | "invalid-patch";
  readonly message: string;
  readonly key?: string | undefined;
  readonly cause?: unknown;
}> {}

/** Why a removed and an added item were taken to be one renamed item. A guess, not a record. */
export const Inferred = Schema.Struct({
  reason: Schema.String,
  /** How much of the two items matched, from 0 to 1. */
  similarity: Schema.Number,
});
export type Inferred = typeof Inferred.Type;

/** The key of the item to come directly after, or `null` for the start of the array. */
const follows = Schema.NullOr(Schema.String);

/**
 * One change to an array, addressed by item key. Operations apply in sequence.
 * A `change` or `rename` holds a JSON Patch relative to the item, not the array.
 */
export const Operation = Schema.Union([
  Schema.Struct({ op: Schema.Literal("remove"), key: Schema.String }),
  Schema.Struct({
    op: Schema.Literal("rename"),
    key: Schema.String,
    from: Schema.String,
    patch: JsonPatchSchema,
    inferred: Inferred,
  }),
  Schema.Struct({ op: Schema.Literal("add"), key: Schema.String, follows, value: Schema.Json }),
  Schema.Struct({ op: Schema.Literal("move"), key: Schema.String, follows }),
  Schema.Struct({ op: Schema.Literal("change"), key: Schema.String, patch: JsonPatchSchema }),
]);
export type Operation = typeof Operation.Type;

export const Patch = Schema.Array(Operation);
export type Patch = typeof Patch.Type;

/** Decides whether a removed and an added item are one item under a new key. */
export type RenameMatcher<Item> = (before: Item, after: Item) => Inferred | undefined;

export interface Options<Item> {
  readonly item: Schema.ConstraintCodec<Item, unknown>;
  /** An item's stable identity. It must be unique within an array. */
  readonly key: (item: Item) => string;
  /**
   * Turns on rename inference. Without it, a changed key is a `remove` and an
   * `add`. When several pairs match, the most similar are paired first.
   */
  readonly matchRename?: RenameMatcher<Item> | undefined;
}

const leaves = (value: unknown, path: string, out: Set<string>): Set<string> => {
  const children: ReadonlyArray<readonly [string | number, unknown]> = Array.isArray(value)
    ? value.map((item, index) => [index, item] as const)
    : typeof value === "object" && value !== null
      ? Object.entries(value).filter(([, item]) => item !== undefined)
      : [];
  if (children.length === 0) out.add(`${path}=${canonicalText(value)}`);
  for (const [key, item] of children) leaves(item, `${path}/${JSON.stringify(key)}`, out);
  return out;
};

/** The share of leaf values two JSON-like values have in common (Jaccard), from 0 to 1. */
export const similarity = (a: unknown, b: unknown): number => {
  const left = leaves(a, "", new Set());
  const right = leaves(b, "", new Set());
  let common = 0;
  for (const leaf of left) if (right.has(leaf)) common += 1;
  return common / (left.size + right.size - common);
};

/**
 * Matches items whose leaf values, apart from the `ignore`d properties, are at
 * least `threshold` alike. Ignore the properties the key is made from.
 */
export const similarItems =
  (options: {
    readonly ignore: ReadonlyArray<string>;
    /** Defaults to 0.75. */
    readonly threshold?: number | undefined;
  }): RenameMatcher<object> =>
  (before, after) => {
    const strip = (item: object) =>
      Object.fromEntries(Object.entries(item).filter(([name]) => !options.ignore.includes(name)));
    const score = similarity(strip(before), strip(after));
    return score >= (options.threshold ?? 0.75)
      ? { reason: `${Math.round(score * 100)}% of the item matches`, similarity: score }
      : undefined;
  };

/** An item with its key and its encoded JSON. */
export interface Entry<Item> {
  readonly key: string;
  readonly item: Item;
  readonly json: Schema.Json;
}

/** The error for two items that share a key. */
export const duplicate = (key: string) =>
  new KeyedArrayError({
    reason: "duplicate-key",
    message: `Two items have the key ${JSON.stringify(key)}`,
    key,
  });

/** The error for an item whose key changed under a patch that should have kept it. */
export const keyMismatch = (key: string, actual: string) =>
  new KeyedArrayError({
    reason: "key-mismatch",
    message: `The item patched as ${JSON.stringify(key)} has the key ${JSON.stringify(actual)}`,
    key,
  });

const invalidItem = (cause: Schema.SchemaError) =>
  new KeyedArrayError({ reason: "invalid-item", message: cause.message, cause });

const entriesOf = <Item>(
  options: Options<Item>,
  items: ReadonlyArray<Item>,
): Result.Result<Map<string, Entry<Item>>, KeyedArrayError> => {
  const encode = Schema.encodeResult(Schema.toCodecJson(options.item));
  const entries = new Map<string, Entry<Item>>();
  for (const item of items) {
    const key = options.key(item);
    if (entries.has(key)) return Result.fail(duplicate(key));
    const json = encode(item);
    if (Result.isFailure(json)) return Result.fail(invalidItem(json.failure));
    entries.set(key, { key, item, json: json.success });
  }
  return Result.succeed(entries);
};

/** Indexes of a longest strictly increasing subsequence. */
const longestIncreasing = (values: ReadonlyArray<number>): Set<number> => {
  const tails: Array<number> = [];
  const previous: Array<number> = [];
  values.forEach((value, index) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[tails[middle]!]! < value) low = middle + 1;
      else high = middle;
    }
    previous.push(low === 0 ? -1 : tails[low - 1]!);
    tails[low] = index;
  });
  const out = new Set<number>();
  for (let index = tails.at(-1) ?? -1; index !== -1; index = previous[index]!) out.add(index);
  return out;
};

const pairRenames = <Item>(
  match: RenameMatcher<Item>,
  removed: ReadonlyArray<Entry<Item>>,
  added: ReadonlyArray<Entry<Item>>,
) => {
  const candidates = removed.flatMap((before, i) =>
    added.flatMap((after, j) => {
      const inferred = match(before.item, after.item);
      return inferred === undefined ? [] : [{ before, after, inferred, i, j }];
    }),
  );
  candidates.sort(
    (x, y) => y.inferred.similarity - x.inferred.similarity || x.i - y.i || x.j - y.j,
  );
  const used = new Set<string>();
  const renames = new Map<string, { readonly from: Entry<Item>; readonly inferred: Inferred }>();
  for (const { before, after, inferred } of candidates) {
    if (used.has(before.key) || renames.has(after.key)) continue;
    used.add(before.key);
    renames.set(after.key, { from: before, inferred });
  }
  return renames;
};

/**
 * {@link diff} over items already keyed. `shallow` picks the part of an item
 * that `change` and `rename` patches describe; an `add` always holds the whole item.
 */
export const diffEntries = <Item>(
  before: ReadonlyMap<string, Entry<Item>>,
  after: ReadonlyMap<string, Entry<Item>>,
  matchRename?: RenameMatcher<Item> | undefined,
  shallow: (json: Schema.Json) => Schema.Json = (json) => json,
): Patch => {
  const removed = [...before.values()].filter(({ key }) => !after.has(key));
  const added = [...after.values()].filter(({ key }) => !before.has(key));
  const renames =
    matchRename === undefined ? new Map<string, never>() : pairRenames(matchRename, removed, added);
  const renamedFrom = new Set([...renames.values()].map(({ from }) => from.key));

  const out: Array<Operation> = [];
  for (const { key } of removed) if (!renamedFrom.has(key)) out.push({ op: "remove", key });
  for (const [key, { from, inferred }] of renames)
    out.push({
      op: "rename",
      key,
      from: from.key,
      patch: JsonPatch.get(shallow(from.json), shallow(after.get(key)!.json)),
      inferred,
    });

  const positions = new Map([...before.keys()].map((key, index) => [key, index]));
  const positionOf = (key: string) => positions.get(renames.get(key)?.from.key ?? key);
  const survivors = [...after.keys()].filter((key) => positionOf(key) !== undefined);
  const run = longestIncreasing(survivors.map((key) => positionOf(key)!));
  const stationary = new Set(survivors.filter((_, index) => run.has(index)));

  let previous: string | null = null;
  for (const { key, json } of after.values()) {
    const old = before.get(key);
    if (positionOf(key) === undefined) out.push({ op: "add", key, follows: previous, value: json });
    else if (!stationary.has(key)) out.push({ op: "move", key, follows: previous });
    if (old !== undefined) {
      const patch = JsonPatch.get(shallow(old.json), shallow(json));
      if (patch.length > 0) out.push({ op: "change", key, patch });
    }
    previous = key;
  }
  return out;
};

/**
 * The operations that turn one array into another. Inserting an item is one
 * `add`, and only items outside the longest run that kept its order are `move`d.
 */
export const diff = <Item>(
  options: Options<Item>,
  oldItems: ReadonlyArray<Item>,
  newItems: ReadonlyArray<Item>,
): Result.Result<Patch, KeyedArrayError> =>
  Result.gen(function* () {
    const before = yield* entriesOf(options, oldItems);
    const after = yield* entriesOf(options, newItems);
    return diffEntries(before, after, options.matchRename);
  });

/** How {@link applyEntries} builds an item from JSON and patches one. */
export interface ApplyHooks<Item> {
  readonly entryOf: (key: string, json: Schema.Json) => Result.Result<Entry<Item>, KeyedArrayError>;
  readonly patchItem: (
    key: string,
    json: Schema.Json,
    patch: JsonPatch.JsonPatch,
  ) => Result.Result<Schema.Json, KeyedArrayError>;
}

/** The error for a patch that does not fit the item it names. */
export const invalidPatch = (key: string, cause: unknown) =>
  new KeyedArrayError({
    reason: "invalid-patch",
    message: `The patch does not fit the item ${JSON.stringify(key)}`,
    key,
    cause,
  });

/** {@link apply} over items already keyed. */
export const applyEntries = <Item>(
  initial: ReadonlyArray<Entry<Item>>,
  patch: Patch,
  hooks: ApplyHooks<Item>,
): Result.Result<ReadonlyArray<Entry<Item>>, KeyedArrayError> =>
  Result.gen(function* () {
    const entries = [...initial];
    const { entryOf } = hooks;

    const find = (key: string): Result.Result<number, KeyedArrayError> => {
      const index = entries.findIndex((entry) => entry.key === key);
      return index === -1
        ? Result.fail(
            new KeyedArrayError({
              reason: "unknown-key",
              message: `No item has the key ${JSON.stringify(key)}`,
              key,
            }),
          )
        : Result.succeed(index);
    };
    const unused = (key: string): Result.Result<void, KeyedArrayError> =>
      entries.some((entry) => entry.key === key)
        ? Result.fail(duplicate(key))
        : Result.succeed(undefined);
    const patched = (key: string, json: Schema.Json, itemPatch: JsonPatch.JsonPatch) =>
      Result.flatMap(hooks.patchItem(key, json, itemPatch), (next) => entryOf(key, next));
    const insert = (entry: Entry<Item>, after: string | null) =>
      Result.map(after === null ? Result.succeed(-1) : find(after), (index) => {
        entries.splice(index + 1, 0, entry);
      });

    for (const operation of patch) {
      const { key } = operation;
      if (operation.op === "add") {
        yield* unused(key);
        yield* insert(yield* entryOf(key, operation.value), operation.follows);
      } else if (operation.op === "rename") {
        yield* unused(key);
        const index = yield* find(operation.from);
        entries[index] = yield* patched(key, entries[index]!.json, operation.patch);
      } else {
        const index = yield* find(key);
        if (operation.op === "remove") entries.splice(index, 1);
        else if (operation.op === "move")
          yield* insert(entries.splice(index, 1)[0]!, operation.follows);
        else entries[index] = yield* patched(key, entries[index]!.json, operation.patch);
      }
    }
    return entries;
  });

/** Applies operations in sequence, failing if one names a key that is not there. */
export const apply = <Item>(
  options: Options<Item>,
  patch: Patch,
  items: ReadonlyArray<Item>,
): Result.Result<ReadonlyArray<Item>, KeyedArrayError> =>
  Result.gen(function* () {
    const decode = Schema.decodeUnknownResult(Schema.toCodecJson(options.item));
    const entries = [...(yield* entriesOf(options, items)).values()];
    const next = yield* applyEntries(entries, patch, {
      entryOf: (key, json) =>
        Result.flatMap(Result.mapError(decode(json), invalidItem), (item) =>
          options.key(item) === key
            ? Result.succeed({ key, item, json })
            : Result.fail(keyMismatch(key, options.key(item))),
        ),
      patchItem: (key, json, itemPatch) =>
        Result.try({
          try: () => JsonPatch.apply(itemPatch, json),
          catch: (cause) => invalidPatch(key, cause),
        }),
    });
    return next.map(({ item }) => item);
  });

/**
 * {@link diff} and {@link apply} as an Effect `Differ`. A `Differ` has no error
 * channel, so this one throws `KeyedArrayError`.
 */
export const differ = <Item>(
  options: Options<Item>,
): Differ.Differ<ReadonlyArray<Item>, Patch> => ({
  empty: [],
  diff: (oldItems, newItems) => Result.getOrThrow(diff(options, oldItems, newItems)),
  combine: (first, second) => [...first, ...second],
  patch: (oldItems, patch) => Result.getOrThrow(apply(options, patch, oldItems)),
});
