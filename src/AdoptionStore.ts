import { Context, Effect, Layer, Schema } from "effect";
import type { AdoptionStoreError } from "./Diagnostic.js";

const Count = Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)));

export const Status = Schema.Literals([
  "pending",
  "running",
  "paused",
  "completed",
  "failed",
  "aborted",
]);
export type Status = typeof Status.Type;

export const Event = Schema.Literals(["start", "pause", "resume", "complete", "fail", "abort"]);
export type Event = typeof Event.Type;

/** What stopped a failed adoption. */
export const Failure = Schema.Struct({
  /**
   * - `drift`: the resource was not in the state the plan expected.
   * - `target`: the target could not read or change it.
   * - `body`: its observed body could not be decoded or patched.
   */
  reason: Schema.Literals(["drift", "target", "body"]),
  /** The resource. */
  id: Schema.String,
  message: Schema.String,
});
export type Failure = typeof Failure.Type;

/** The stored state of one adoption, apart from its items. */
export const Adoption = Schema.Struct({
  id: Schema.String,
  planId: Schema.String,
  status: Status,
  chunkSize: Count,
  /** Set while the status is `failed`. */
  failure: Schema.NullOr(Failure),
  /** Every transition so far, with its time in epoch milliseconds. */
  transitions: Schema.Array(Schema.Struct({ event: Event, at: Schema.Number })),
  /** Goes up by one with every update. */
  revision: Count,
});
export type Adoption = typeof Adoption.Type;

/**
 * How far one action has got:
 *
 * - `proposed`: it is in the plan. Nothing has been sent.
 * - `attempted`: it was about to be sent, and may or may not have taken effect.
 * - `complete`: the target was observed in the desired state.
 * - `kept`: the plan changes nothing here.
 * - `blocked`: the plan blocks it, or something it depends on.
 */
export const ItemStatus = Schema.Literals(["proposed", "attempted", "complete", "kept", "blocked"]);
export type ItemStatus = typeof ItemStatus.Type;

export const Item = Schema.Struct({
  /** The id of the action's resource. */
  id: Schema.String,
  status: ItemStatus,
  /** 0 on a `complete` item means it was found already done. */
  attempts: Count,
  /** Whether the target accepted the last attempt. */
  acknowledged: Schema.Boolean,
  /** Why the last attempt failed. */
  error: Schema.NullOr(Schema.String),
  /** Goes up by one with every update. */
  revision: Count,
});
export type Item = typeof Item.Type;

/**
 * Keeps adoptions between runs. Each write must be durable before it returns.
 * An update applies only if the stored revision is one less than the given one,
 * and says whether it did; that check and the write must be atomic.
 */
export interface AdoptionStoreService {
  /** Stores a new adoption with its items, or gives `false` if the id is taken. */
  readonly create: (
    adoption: Adoption,
    items: ReadonlyArray<Item>,
  ) => Effect.Effect<boolean, AdoptionStoreError>;
  readonly get: (id: string) => Effect.Effect<Adoption | null, AdoptionStoreError>;
  readonly update: (adoption: Adoption) => Effect.Effect<boolean, AdoptionStoreError>;
  /** The items in the order they were created. */
  readonly items: (id: string) => Effect.Effect<ReadonlyArray<Item>, AdoptionStoreError>;
  readonly updateItem: (id: string, item: Item) => Effect.Effect<boolean, AdoptionStoreError>;
}

export class AdoptionStore extends Context.Service<AdoptionStore, AdoptionStoreService>()(
  "effect-reconcile/AdoptionStore",
) {}

/** A store that lives as long as the layer, for tests. */
export const layerMemory: Layer.Layer<AdoptionStore> = Layer.sync(AdoptionStore, () => {
  const adoptions = new Map<string, Adoption>();
  const items = new Map<string, Map<string, Item>>();
  return {
    create: (adoption, initial) =>
      Effect.sync(() => {
        if (adoptions.has(adoption.id)) return false;
        adoptions.set(adoption.id, adoption);
        items.set(adoption.id, new Map(initial.map((item) => [item.id, item])));
        return true;
      }),
    get: (id) => Effect.sync(() => adoptions.get(id) ?? null),
    update: (adoption) =>
      Effect.sync(() => {
        if (adoptions.get(adoption.id)?.revision !== adoption.revision - 1) return false;
        adoptions.set(adoption.id, adoption);
        return true;
      }),
    items: (id) => Effect.sync(() => [...(items.get(id)?.values() ?? [])]),
    updateItem: (id, item) =>
      Effect.sync(() => {
        const stored = items.get(id);
        if (stored?.get(item.id)?.revision !== item.revision - 1) return false;
        stored.set(item.id, item);
        return true;
      }),
  };
});
