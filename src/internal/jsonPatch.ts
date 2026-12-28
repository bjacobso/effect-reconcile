import { type JsonPatch, Schema } from "effect";

const description = Schema.optionalKey(Schema.String);

/** A codec for the operations `effect/JsonPatch` produces and applies. */
export const JsonPatchSchema: Schema.Codec<JsonPatch.JsonPatch, Schema.Json> = Schema.toCodecJson(
  Schema.Array(
    Schema.Union([
      Schema.Struct({
        op: Schema.Literal("add"),
        path: Schema.String,
        value: Schema.Json,
        description,
      }),
      Schema.Struct({ op: Schema.Literal("remove"), path: Schema.String, description }),
      Schema.Struct({
        op: Schema.Literal("replace"),
        path: Schema.String,
        value: Schema.Json,
        description,
      }),
    ]),
  ),
);
