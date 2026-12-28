import { Data } from "effect";

/** A body could not be encoded, decoded, compared, or patched. */
export class BodyError extends Data.TaggedError("BodyError")<{
  readonly reason: "encode" | "decode" | "diff" | "patch";
  /** The resource the body belongs to. */
  readonly id: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** The inputs to a plan are inconsistent, so no plan can be made from them. */
export class ReconcileError extends Data.TaggedError("ReconcileError")<{
  readonly reason:
    | "duplicate-id"
    | "missing-dependency"
    | "dependency-cycle"
    | "invalid-decision"
    | "inconsistent-snapshot"
    | "unencodable-plan";
  /** The resources involved. */
  readonly ids: ReadonlyArray<string>;
  readonly message: string;
}> {}

/** Input is not a plan that this version of the library, with this format, can read. */
export class PlanDecodeError extends Data.TaggedError("PlanDecodeError")<{
  readonly reason: "unsupported-version" | "schema" | "differ-mismatch" | "digest-mismatch";
  readonly message: string;
}> {}

/** One resource that is no longer in the state a plan was made against. */
export interface Drift {
  readonly id: string;
  /** What changed: the body, or only the version token. */
  readonly reason: "digest" | "version";
  /** `null` means the resource was expected not to exist. */
  readonly expected: string | null;
  /** `null` means the resource does not exist, or no longer reports a version. */
  readonly actual: string | null;
}

/** A plan is stale. Nothing was applied; make a new plan. */
export class DriftError extends Data.TaggedError("DriftError")<{
  readonly planId: string;
  readonly drift: ReadonlyArray<Drift>;
  readonly message: string;
}> {}

/** An adoption cannot do what was asked of it. */
export class AdoptionError extends Data.TaggedError("AdoptionError")<{
  readonly reason:
    | "already-exists"
    | "not-found"
    | "invalid-chunk-size"
    | "invalid-plan"
    | "wrong-plan"
    | "plan-blocked"
    | "invalid-transition"
    | "conflict";
  readonly id: string;
  readonly message: string;
}> {}

/** A `Target` implementation could not read or change a resource. */
export class TargetError extends Data.TaggedError("TargetError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** An `AdoptionStore` implementation failed. */
export class AdoptionStoreError extends Data.TaggedError("AdoptionStoreError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
