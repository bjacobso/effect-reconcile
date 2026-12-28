import { type Differ, type JsonPatch, Result, Schema } from "effect";
import { BodyError } from "./Diagnostic.js";
import { JsonPatchSchema } from "./internal/jsonPatch.js";
import * as KeyedArray from "./KeyedArray.js";
import * as KeyedTree from "./KeyedTree.js";

/** How the bodies of a plan's resources are encoded, compared, and patched. */
export interface Body<A, Patch> {
  /** Recorded in a plan, so that it is not read with another differ. */
  readonly name: string;
  readonly schema: Schema.Codec<A, Schema.Json>;
  readonly patch: Schema.Codec<Patch, Schema.Json>;
  readonly differ: Differ.Differ<A, Patch>;
}

/**
 * A body with its own differ. `differ` may throw; the library turns that into a
 * `BodyError`. Its patches must satisfy `patch(old, diff(old, new)) = new`.
 */
export const make = <A, Patch>(options: {
  readonly name: string;
  readonly schema: Schema.ConstraintCodec<A, unknown>;
  readonly patch: Schema.ConstraintCodec<Patch, unknown>;
  readonly differ: Differ.Differ<A, Patch>;
}): Body<A, Patch> => ({
  name: options.name,
  schema: Schema.toCodecJson(options.schema),
  patch: Schema.toCodecJson(options.patch),
  differ: options.differ,
});

/** The default: RFC 6902 patches from Effect's `Schema.toDifferJsonPatch`. */
export const jsonPatch = <A>(
  schema: Schema.ConstraintCodec<A, unknown>,
): Body<A, JsonPatch.JsonPatch> =>
  make({
    name: "json-patch",
    schema,
    patch: JsonPatchSchema,
    differ: Schema.toDifferJsonPatch(schema),
  });

/** A body that is an array of keyed items. See `KeyedArray`. */
export const keyedArray = <Item>(
  options: KeyedArray.Options<Item>,
): Body<ReadonlyArray<Item>, KeyedArray.Patch> =>
  make({
    name: "keyed-array",
    schema: Schema.Array(options.item),
    patch: KeyedArray.Patch,
    differ: KeyedArray.differ(options),
  });

/** A body that is an object with keyed arrays inside it, at any depth. See `KeyedTree`. */
export const keyedTree = <A>(options: KeyedTree.Options<A>): Body<A, KeyedTree.Patch> =>
  make({
    name: "keyed-tree",
    schema: options.schema,
    patch: KeyedTree.Patch,
    differ: KeyedTree.differ(options),
  });

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const attempt = <A>(id: string, reason: BodyError["reason"], run: () => A) =>
  Result.try({
    try: run,
    catch: (cause) => new BodyError({ reason, id, message: messageOf(cause), cause }),
  });

export const encode = <A, Patch>(
  body: Body<A, Patch>,
  id: string,
  value: A,
): Result.Result<Schema.Json, BodyError> =>
  attempt(id, "encode", () => Schema.encodeSync(body.schema)(value));

export const decode = <A, Patch>(
  body: Body<A, Patch>,
  id: string,
  value: unknown,
): Result.Result<A, BodyError> =>
  attempt(id, "decode", () => Schema.decodeUnknownSync(body.schema)(value));

export const diff = <A, Patch>(
  body: Body<A, Patch>,
  id: string,
  oldValue: A,
  newValue: A,
): Result.Result<Patch, BodyError> =>
  attempt(id, "diff", () => body.differ.diff(oldValue, newValue));

export const patch = <A, Patch>(
  body: Body<A, Patch>,
  id: string,
  oldValue: A,
  change: Patch,
): Result.Result<A, BodyError> => attempt(id, "patch", () => body.differ.patch(oldValue, change));
