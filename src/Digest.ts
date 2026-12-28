import { Effect, type Layer, type Schema } from "effect";
import { Digest } from "effect/crypto";
import { canonicalText } from "./internal/canonical.js";

/**
 * Turns a JSON value into a digest. Two values that should count as equal must
 * get the same digest, whatever the order of their object keys.
 *
 * `R` is what computing it requires: by default Effect's `Digest` service, which
 * {@link layerWebCrypto} provides. A digest that requires nothing fits as well.
 */
export type DigestFunction<R = Digest.Digest> = (
  value: Schema.Json,
) => Effect.Effect<string, never, R>;

/** JSON text with sorted object keys and no whitespace. */
export const canonicalJson: (value: Schema.Json) => string = canonicalText;

/**
 * Makes a digest function from a synchronous hash of text. The hash receives
 * {@link canonicalJson}, so object key order does not matter.
 */
export const fromTextHash =
  (hash: (text: string) => string): DigestFunction<never> =>
  (value) =>
    Effect.sync(() => hash(canonicalJson(value)));

/** Like {@link fromTextHash}, for a hash that is an effect. */
export const fromTextHashEffect =
  <R = never>(hash: (text: string) => Effect.Effect<string, never, R>): DigestFunction<R> =>
  (value) =>
    Effect.suspend(() => hash(canonicalJson(value)));

/**
 * The default digest: lowercase hex SHA-256 of the UTF-8 bytes of
 * {@link canonicalJson}, computed by Effect's `Digest` service. Any other SHA-256
 * over the same bytes gives the same digest, so digests can be recomputed and
 * compared elsewhere.
 */
export const sha256: DigestFunction = fromTextHashEffect((text) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(text));
  }),
);

/**
 * Provides Effect's `Digest` service from the platform's WebCrypto. This is the
 * layer of the same name in `effect/crypto`. Without `crypto.subtle`, as on a web
 * page that is not served securely, {@link sha256} dies.
 */
export const layerWebCrypto: Layer.Layer<Digest.Digest> = Digest.layerWebCrypto;
