import type { Schema } from "effect";
import type { DigestFunction } from "../Digest.js";

/** The digest of an encoded plan without its `id`. */
export const contentId = (digest: DigestFunction, encoded: Schema.JsonObject): string => {
  const { id: _id, ...content } = encoded;
  return digest(content);
};
