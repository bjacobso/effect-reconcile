import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import {
  Adoption,
  AdoptionStore,
  Body,
  Digest,
  Plan,
  Target,
  VersionChange,
} from "../src/index.js";
import { customDigest, makeTarget, runFixture } from "./helpers.js";

/**
 * A food certificate is required of kitchen workers in California. The new policy
 * requires it in Arizona instead. All of this vocabulary belongs to the caller.
 */
interface Rule {
  readonly id: string;
  readonly form: string;
  readonly role: string;
  readonly state: string;
}
interface Policy {
  readonly rules: ReadonlyArray<Rule>;
}
interface Placement {
  readonly id: string;
  readonly client: string;
  readonly facts: ReadonlyArray<{
    readonly statement: string;
    readonly field: "role" | "state";
    readonly value: string;
  }>;
}

const Requirement = Schema.Struct({ form: Schema.String, dueInDays: Schema.Number });
const Input = Schema.Union([
  Schema.Struct({ rule: Schema.String }),
  Schema.Struct({ statement: Schema.String, field: Schema.String, value: Schema.String }),
]);
type Input = typeof Input.Type;

const everywhere: Rule[] = ["CA", "AZ", "NV"].map((state) => ({
  id: `tax-${state}`,
  form: "tax-form",
  role: "kitchen",
  state,
}));
const california: Policy = {
  rules: [...everywhere, { id: "food-ca", form: "food-cert", role: "kitchen", state: "CA" }],
};
const arizona: Policy = {
  rules: [...everywhere, { id: "food-az", form: "food-cert", role: "kitchen", state: "AZ" }],
};

const placement = (id: string, client: string, state: string): Placement => ({
  id,
  client,
  facts: [
    { statement: `${id}#1`, field: "role", value: "kitchen" },
    { statement: `${id}#2`, field: "state", value: state },
  ],
});
const placements = [
  placement("ana", "bistro", "CA"),
  placement("ben", "bistro", "AZ"),
  placement("cho", "diner", "NV"),
];

const evaluate = (policy: Policy, { facts }: Placement) =>
  policy.rules
    .filter((rule) => facts.every(({ field, value }) => rule[field] === value))
    .map((rule) => ({
      id: rule.form,
      body: { form: rule.form, dueInDays: 30 },
      inputs: [{ rule: rule.id }, ...facts] as ReadonlyArray<Input>,
    }));

const format = VersionChange.format({
  body: Body.jsonPatch(Requirement),
  input: Input,
  digest: customDigest,
});
const makePlan = (subjects: ReadonlyArray<Placement>) =>
  VersionChange.plan(format, {
    basis: "log@42",
    from: { id: "policy@1", value: california },
    to: { id: "policy@2", value: arizona },
    subjects,
    evaluate,
    scopes: ({ client, facts }) => [client, ...facts.map(({ value }) => value).slice(1)],
  });

const plan = await runFixture(makePlan(placements));

layer(Digest.layerWebCrypto)("a requirement that moves from California to Arizona", (it) => {
  const lost = VersionChange.actionId("ana", "food-cert");
  const gained = VersionChange.actionId("ben", "food-cert");

  it.effect("is lost by one placement and gained by another", () =>
    Effect.gen(function* () {
      expect(plan.actions.filter(Plan.isEffective).map(({ _tag, id }) => [_tag, id])).toEqual([
        ["Retire", lost],
        ["Add", gained],
      ]);
      expect(yield* makePlan([...placements].reverse())).toEqual(plan);
    }),
  );

  it("is counted in total and by client and state", () => {
    const { byScope, total } = VersionChange.impact(plan);
    expect(total).toEqual({
      add: 1,
      change: 0,
      replace: 0,
      retire: 1,
      keep: 3,
      blocked: 0,
      subjectsAffected: 2,
      pinned: 0,
    });
    expect(byScope.map(({ add, retire, scope }) => [scope, add, retire])).toEqual([
      ["AZ", 1, 0],
      ["CA", 0, 1],
      ["NV", 0, 0],
      ["bistro", 1, 1],
      ["diner", 0, 0],
    ]);
    expect(
      VersionChange.bySubject(plan).map(({ actions, subject }) => [subject, actions.length]),
    ).toEqual([
      ["ana", 2],
      ["ben", 2],
      ["cho", 1],
    ]);
  });

  it.effect("is traced back to the rule and statements behind it, even from a stored plan", () =>
    Effect.gen(function* () {
      const stored = JSON.parse(JSON.stringify(Plan.encode(format, plan)));
      const read = yield* Plan.decode(format, stored);
      expect(VersionChange.trace(read, lost)).toEqual({
        id: lost,
        action: "Retire",
        basis: "log@42",
        subject: "ana",
        outcome: "food-cert",
        scopes: ["bistro", "CA"],
        from: {
          version: "policy@1",
          inputs: [
            { rule: "food-ca" },
            { statement: "ana#1", field: "role", value: "kitchen" },
            { statement: "ana#2", field: "state", value: "CA" },
          ],
        },
        to: null,
        governedBy: "policy@2",
        pinned: false,
        note: null,
      });
      expect(VersionChange.trace(read, gained)).toMatchObject({
        action: "Add",
        from: null,
        to: { version: "policy@2", inputs: [{ rule: "food-az" }, {}, { value: "AZ" }] },
      });
      expect(VersionChange.trace(read, "nobody/food-cert")).toBeUndefined();
      expect(VersionChange.samples(read).map(({ id }) => id)).toEqual([lost, gained]);
      expect(VersionChange.samples(read, { scope: "AZ" }).map(({ id }) => id)).toEqual([gained]);
      expect(VersionChange.samples(read, { limit: 0 })).toEqual([]);
    }),
  );

  it.effect("is adopted in stages", () => {
    const target = makeTarget(
      Object.fromEntries(
        placements.flatMap((subject) =>
          evaluate(california, subject).map(({ body, id }) => [
            VersionChange.actionId(subject.id, id),
            body,
          ]),
        ),
      ),
    );
    return Effect.gen(function* () {
      const spec = { id: "adopt-policy-2", format, plan };
      yield* Adoption.create({ ...spec, chunkSize: 1 });
      yield* Adoption.start(spec);
      const { adoption } = yield* Adoption.run(spec);
      expect(adoption.status).toBe("completed");
      expect(Object.keys(target.state())).toEqual([
        "ana/tax-form",
        "ben/food-cert",
        "ben/tax-form",
        "cho/tax-form",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(AdoptionStore.layerMemory, Layer.succeed(Target.Target, target.service)),
      ),
    );
  });
});
