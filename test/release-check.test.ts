import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { rolldown } from "rolldown";

interface PackageJson {
  readonly exports: Record<string, { readonly types: string; readonly import: string }>;
}

const readExports = async () => {
  const raw = await fs.readFile(path.resolve("package.json"), "utf8");
  return Object.entries((JSON.parse(raw) as PackageJson).exports);
};

const bundleForBrowser = async (file: string) => {
  const warnings: Array<string> = [];
  const bundle = await rolldown({
    input: path.resolve(file),
    platform: "browser",
    external: [/^effect(\/.*)?$/],
    // Keep every module an entry point imports, including any it does not use.
    treeshake: false,
    onwarn: (warning) => {
      warnings.push(warning.message);
    },
  });
  try {
    const { output } = await bundle.generate({ format: "esm" });
    const chunks = output.filter((item) => item.type === "chunk");
    return {
      warnings,
      code: chunks.map((chunk) => chunk.code).join("\n"),
      imports: chunks.flatMap((chunk) => chunk.imports),
      modules: chunks.flatMap((chunk) => chunk.moduleIds).map((id) => path.basename(id)),
    };
  } finally {
    await bundle.close();
  }
};

describe("release checks", () => {
  it("builds every file named in package.json exports", async () => {
    const entries = await readExports();
    expect(entries.map(([subpath]) => subpath)).toEqual(
      expect.arrayContaining([".", "./Reconcile", "./Adoption"]),
    );
    for (const [, target] of entries) {
      for (const file of [target.import, target.types]) {
        expect((await fs.stat(path.resolve(file))).size, file).toBeGreaterThan(0);
      }
    }
  });

  it("bundles every entry point for the browser without Node built-ins", async () => {
    for (const [subpath, target] of await readExports()) {
      const { code, imports, warnings } = await bundleForBrowser(target.import);
      expect(warnings, subpath).toEqual([]);
      expect(
        imports.filter((name) => !/^effect(\/|$)/.test(name)),
        subpath,
      ).toEqual([]);
      expect(code, subpath).not.toMatch(/["']node:|\bBuffer\b/);
    }
  });

  it("keeps the runner out of the pure entry points", async () => {
    for (const name of ["KeyedArray", "Plan", "Reconcile", "VersionChange"]) {
      const { modules } = await bundleForBrowser(`dist/${name}.js`);
      expect(modules, name).toContain(`${name}.js`);
      for (const effectful of ["Adoption.js", "AdoptionStore.js", "Target.js"]) {
        expect(modules, name).not.toContain(effectful);
      }
    }
  });

  it("keeps KeyedArray free of the rest of the library", async () => {
    const { modules } = await bundleForBrowser("dist/KeyedArray.js");
    // `runtime.js` is the bundler's own.
    expect(modules.filter((name) => name !== "runtime.js").sort()).toEqual([
      "KeyedArray.js",
      "canonical.js",
      "jsonPatch.js",
    ]);
  });

  it("has no Node imports in src", async () => {
    const files = await fs.readdir(path.resolve("src"), { recursive: true });
    for (const file of files.filter((name) => name.endsWith(".ts"))) {
      const source = await fs.readFile(path.resolve("src", file), "utf8");
      expect(source, file).not.toMatch(/from "(node:|(fs|path|crypto|buffer)")/);
    }
  });

  it("has no domain vocabulary in src", async () => {
    const files = await fs.readdir(path.resolve("src"), { recursive: true });
    for (const file of files.filter((name) => name.endsWith(".ts"))) {
      const source = await fs.readFile(path.resolve("src", file), "utf8");
      expect(source, file).not.toMatch(
        /\bplacements?\b|polic(y|ies)|statement|employe|\btasks?\b|\bforms?\b|\bcases?\b|\btenant/i,
      );
    }
  });
});
