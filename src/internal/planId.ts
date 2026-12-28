import type { Effect, Schema } from "effect";
import type { Digest } from "effect/crypto";
import type { DigestFunction } from "../Digest.js";

/** How many digests are computed at once. */
export const HASH_CONCURRENCY = 16;

/** The digest of an encoded plan without its `id`. */
export const contentId = (
  digest: DigestFunction,
  encoded: Schema.JsonObject,
): Effect.Effect<string, never, Digest.Digest> => {
  const { id: _id, ...content } = encoded;
  return digest(content);
};
