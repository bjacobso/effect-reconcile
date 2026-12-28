import type { Schema } from "effect";
import { canonicalText } from "./internal/canonical.js";
import { sha256Hex } from "./internal/sha256.js";

/**
 * Turns a JSON value into a digest. Two values that should count as equal must
 * get the same digest, whatever the order of their object keys.
 *
 * It is synchronous because diffs and plans are pure. WebCrypto's digest is not,
 * so use {@link sha256} or another synchronous hash.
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

/**
 * The default digest: lowercase hex SHA-256 of the UTF-8 bytes of
 * {@link canonicalJson}. It is implemented here, so it runs anywhere and needs
 * no platform hash. An asynchronous SHA-256 over the same text gives the same
 * digest, so digests can be recomputed and compared elsewhere.
 */
export const sha256: DigestFunction = fromTextHash((text) =>
  sha256Hex(new TextEncoder().encode(text)),
);
