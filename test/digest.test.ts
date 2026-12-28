import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { Result, Schema } from "effect";
import { Body, Digest, Plan, Reconcile } from "../src/index.js";

const reference = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe("Digest.sha256", () => {
  it("matches the FIPS 180-4 examples", () => {
    // "abc" and the empty message, through canonical JSON of a string would add quotes,
    // so these go through `fromTextHash`'s contract: the hash of the canonical text.
    expect(Digest.sha256("abc")).toBe(reference('"abc"'));
    expect(Digest.sha256({})).toBe(reference("{}"));
    expect(reference("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("agrees with the platform hash at every padding boundary and beyond one block", () => {
    for (let length = 0; length < 200; length++) {
      const value = "é".repeat(length % 7) + "a".repeat(length);
      expect(Digest.sha256(value)).toBe(reference(JSON.stringify(value)));
    }
    const large = { items: Array.from({ length: 5000 }, (_, i) => ({ i, text: `値${i}` })) };
    expect(Digest.sha256(large)).toBe(reference(Digest.canonicalJson(large)));
  });

  it("ignores object key order", () => {
    expect(Digest.sha256({ a: 1, b: [true, null] })).toBe(Digest.sha256({ b: [true, null], a: 1 }));
  });

  it("is the default digest of a plan", () => {
    const format = Plan.format({ body: Body.jsonPatch(Schema.Number), reason: Schema.String });
    const plan = Result.getOrThrow(
      Reconcile.plan(format, {
        basis: "b",
        desired: [{ id: "x", body: 2 }],
        observed: [{ id: "x", body: 1 }],
        decide: ({ _tag }) => ({ reason: _tag }),
      }),
    );
    expect(plan.actions[0]).toMatchObject({ before: reference("1"), after: reference("2") });
  });
});
