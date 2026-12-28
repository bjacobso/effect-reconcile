import type { Schema } from "effect";
import { canonicalText } from "./internal/canonical.js";

/**
 * Turns a JSON value into a digest. Two values that should count as equal must
 * get the same digest, whatever the order of their object keys.
 *
 * It is synchronous because diffs and plans are pure. WebCrypto's digest is not,
 * so use a synchronous hash.
 */
export type DigestFunction = (value: Schema.Json) => string;

/** JSON text with sorted object keys and no whitespace. */
export const canonicalJson: (value: Schema.Json) => string = canonicalText;

/**
 * Makes a digest function from a hash of text. The hash receives
 * {@link canonicalJson}, so object key order does not matter.
 */
export const fromTextHash =
  (hash: (text: string) => string): DigestFunction =>
  (value) =>
    hash(canonicalJson(value));
