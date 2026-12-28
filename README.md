# effect-reconcile

Desired state against observed state for [Effect](https://effect.website) v4: compare two sets, review the difference as a plan, and apply it in stages.

The library does not know what your resources are. You supply their identity, a schema, and the reasons behind each action. It does no storage or networking; those sit behind two services that you implement.

## Installation

```bash
pnpm add effect-reconcile effect
```

There are no Node built-ins in the library. The example uses Node's hash.

## Example

```ts
import { Effect, Layer, Result, Schema } from "effect";
import { Adoption, AdoptionStore, Body, Plan, Reconcile, Target } from "effect-reconcile";

const Queue = Schema.Struct({ retries: Schema.Number, region: Schema.String });

// What all plans of this kind have in common.
const format = Plan.format({
  body: Body.jsonPatch(Queue),
  reason: Schema.String,
});

const live = { orders: { retries: 3, region: "eu" }, legacy: { retries: 1, region: "eu" } };

// Diff. Add `emails`, change `orders`, retire `legacy`.
const plan = Result.getOrThrow(
  Reconcile.plan(format, {
    basis: "live@2026-01-31T00:00:00Z",
    desired: [
      { id: "orders", body: { retries: 5, region: "eu" } },
      { id: "emails", body: { retries: 3, region: "eu" }, dependsOn: ["orders"] },
    ],
    observed: Object.entries(live).map(([id, body]) => ({ id, body })),
    decide: (difference) => ({ reason: `queues.yaml: ${difference._tag}` }),
  }),
);

// Store the plan, have it reviewed, and read it back.
const json = JSON.stringify(Plan.encode(format, plan));
const reviewed = Result.getOrThrow(Plan.decode(format, JSON.parse(json)));

// Apply it in stages.
const spec = { id: "adoption-1", format, plan: reviewed };
const program = Effect.gen(function* () {
  yield* Adoption.create({ ...spec, chunkSize: 10 });
  yield* Adoption.start(spec); // Fails with DriftError if the plan is stale.
  return yield* Adoption.run(spec);
});

const { adoption } = await Effect.runPromise(
  program.pipe(
    Effect.provide(
      Layer.merge(AdoptionStore.layerMemory, Target.layerMemory(Object.entries(live))),
    ),
  ),
);
// adoption.status === "completed"
```

## Plans

Each resource gets one action, with digests of its body before and after and your reason:

| Action    | Meaning                                                           |
| --------- | ----------------------------------------------------------------- |
| `Add`     | Only desired.                                                     |
| `Change`  | Both, but different. Holds a patch.                               |
| `Replace` | Both, but it has to be retired and recreated. Only if you say so. |
| `Retire`  | Only observed.                                                    |
| `Keep`    | Equal, or a difference left alone on purpose.                     |
| `Blocked` | The plan refuses to choose.                                       |

`decide` can override the default action. If you pass `base`, the digests from when both sides last agreed, an edit made only on the observed side is kept and an edit made on both sides is blocked.

Read both sets from one consistent snapshot and name it in `basis`. The library cannot check this.

## Bodies

A `Change` holds a patch made by the plan's differ. There are three, and `Body.make` takes your own.

| Body              | Use it when                                                                         |
| ----------------- | ----------------------------------------------------------------------------------- |
| `Body.jsonPatch`  | Arrays are short or their order carries no identity. Items are matched by position. |
| `Body.keyedArray` | The body is an array of items that each have a key.                                 |
| `Body.keyedTree`  | The body is an object with keyed arrays inside it, at any depth.                    |

With keys, inserting an item is one `add` wherever it lands, and the items after it are untouched:

```ts
import { Schema } from "effect";
import { Body, KeyedTree } from "effect-reconcile";

const Column = Schema.Struct({ id: Schema.String, label: Schema.String });
const Table = Schema.Struct({
  id: Schema.String,
  columns: Schema.Array(Column),
});
const Board = Schema.Struct({ title: Schema.String, tables: Schema.Array(Table) });

const body = Body.keyedTree({
  schema: Board,
  arrays: {
    "/tables": {
      key: KeyedTree.property("id"),
      arrays: { "/columns": { key: KeyedTree.property("id") } },
    },
  },
});
// A column added to the table `t1` becomes one step:
// { op: "array", path: ["/tables", "t1", "/columns"], operations: [{ op: "add", ... }] }
```

## Digests

`Digest.sha256` is the default: SHA-256 of the body as JSON text with sorted keys, in lowercase hex. It is synchronous and has no platform dependency. Pass `digest` to `Plan.format` to use another.

## Changing versions

`VersionChange.plan` evaluates an old and a new version of something against the same subjects, using your evaluator, and gives an ordinary plan. `pin` keeps chosen outcomes on the old version. `VersionChange.impact` counts the effects in total and by scope, and `VersionChange.trace` follows an action back to the inputs your evaluator reported.

## Applying

| Item status | Meaning                                                    |
| ----------- | ---------------------------------------------------------- |
| `proposed`  | In the plan. Nothing has been sent.                        |
| `attempted` | Sent, or about to be. It may or may not have taken effect. |
| `complete`  | The target was observed in the desired state.              |
| `kept`      | Nothing to do.                                             |
| `blocked`   | Blocked by the plan, or dependent on something that is.    |

- **Drift**: `start` and `resume` check every remaining action first and apply nothing if the plan is stale. Each action is checked again just before it is sent.
- **Crashes**: call `run` again. An attempt that took effect is recognized; one that did not is sent again with the same idempotency key.
- **Slow targets**: `run` returns while the adoption is still `running` if all that is left is to wait. Call it again later.
- **Races**: a change between the check and the write is caught only if your `Target` honors `expectedVersion`. Run each adoption from one place at a time.

## Modules

Each is also an entry point, such as `effect-reconcile/Reconcile`.

| Module          | Contents                                                                   |
| --------------- | -------------------------------------------------------------------------- |
| `Reconcile`     | Compares a desired and an observed set and makes a plan.                   |
| `VersionChange` | Plans the move from one version to another, with pins, impact, and traces. |
| `Plan`          | The plan format: encode, decode, count, and simulate.                      |
| `Body`          | How bodies are compared. JSON Patch by default, or your own differ.        |
| `KeyedArray`    | A differ for arrays of keyed items, with `move` and inferred `rename`.     |
| `KeyedTree`     | The same for keyed arrays inside an object, at any depth.                  |
| `Adoption`      | Applies a plan: create, start, step, run, pause, resume, abort.            |
| `AdoptionStore` | The service that stores progress, and an in-memory layer.                  |
| `Target`        | The service that observes and changes resources, and an in-memory layer.   |
| `Digest`        | The digest function type, the default SHA-256, and canonical JSON.         |
| `Diagnostic`    | Tagged errors.                                                             |

## License

MIT
