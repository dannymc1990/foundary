// The linters the factory knows: `linter` in foundary.config.js names one, `bun foundary init` offers them in a menu.
// A name fills in the gate, edit-hook and snapshot commands; any command the config sets itself wins.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./util";

// --no-install: a missing linter is an error, not a download of whatever has that name on npm.
// --bun: ESLint and Oxlint refuse older Node versions; Bun is always there.
const ESLINT = "bunx --no-install --bun eslint --no-warn-ignored";
const OXLINT = "bunx --no-install --bun oxlint --format=github --no-error-on-unmatched-pattern";
const BIOME = "bunx --no-install biome check";

export const LINTERS = {
  biome: {
    label: "Biome",
    hint: "lints and formats, one fast tool",
    packages: ["@biomejs/biome"],
    configs: /^biome\.jsonc?$/,
    lint: `${BIOME} --reporter=github --no-errors-on-unmatched {files}`,
    all: `${BIOME} . --reporter=github`,
    fix: `${BIOME} --write --no-errors-on-unmatched {file}`,
  },
  eslint: {
    label: "ESLint",
    hint: "the most plugins; does not format",
    packages: ["eslint"],
    configs: /^(eslint\.config\.[cm]?[jt]s|\.eslintrc(\..+)?)$/,
    lint: `${ESLINT} {files}`,
    all: `${ESLINT} .`,
    fix: `${ESLINT} --fix {file}`,
  },
  oxlint: {
    label: "Oxlint",
    hint: "very fast, close to ESLint's rules; does not format",
    packages: ["oxlint"],
    configs: /^(\.oxlintrc\.jsonc?|oxlint\.config\.[cm]?[jt]s)$/,
    lint: `${OXLINT} {files}`,
    all: `${OXLINT} .`,
    fix: `${OXLINT} --fix {file}`,
  },
};

/** "none", null and undefined all mean no linter. Throws on a name we don't know. */
export function linterName(value) {
  if (value === undefined || value === null || value === "none") return null;
  if (!Object.hasOwn(LINTERS, value)) throw new Error(`unknown linter "${value}": use ${Object.keys(LINTERS).join(", ")} or none`);
  return value;
}

/** The part of the config a linter fills in. */
export function linterConfig(name) {
  const l = LINTERS[linterName(name)];
  return l
    ? { linter: name, gate: { lint: l.lint }, standards: { fileFix: l.fix, fileCheck: l.lint.replace("{files}", "{file}") } }
    : { linter: null };
}

/** The snapshot steps of a config that lists none: tests, then lint and typecheck when the repo has them. */
export function defaultSteps(cfg) {
  const tail = "2>&1 | tail -n 150";
  const steps = [{ name: "tests", cmd: `${cfg.tests.fullCmd} ${tail}` }];
  if (cfg.linter) steps.push({ name: "lint", cmd: `${LINTERS[cfg.linter].all} ${tail}` });
  if (cfg.gate.typecheck) steps.push({ name: "typecheck", cmd: `${cfg.gate.typecheck} ${tail}` });
  return steps;
}

/** The linter a repo already uses: one it has a config file for, else one it depends on. */
export function detectLinter(root) {
  const files = readdirSync(root);
  const pj = readJson(join(root, "package.json"), {});
  const deps = { ...pj.dependencies, ...pj.devDependencies };
  const names = Object.keys(LINTERS);
  return names.find((n) => files.some((f) => LINTERS[n].configs.test(f))) ?? names.find((n) => LINTERS[n].packages[0] in deps) ?? null;
}

const flatJs = (exts) => `  {
    ...js.configs.recommended,
    files: ["**/*.{${exts}}"],
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    // needs a list of your globals (browser, Bun, …): turn it on once you have added them
    rules: { ...js.configs.recommended.rules, "no-undef": "off" },
  },
`;

/**
 * What choosing `name` still needs in this repo: packages to install and a starter config file.
 * A repo that has its own linter config keeps it.
 */
export function linterSetup(root, name, templatesDir) {
  const l = LINTERS[linterName(name)];
  if (!l) return { packages: [], config: null, note: null };
  const installed = (p) => readJson(join(root, "node_modules", p, "package.json"), null)?.version;
  const packages = [...l.packages];
  let config = null;
  let note = null;
  const own = readdirSync(root).find((f) => l.configs.test(f));
  if (own) {
    if (name === "oxlint" && !/["'](error|deny)["']/.test(readFileSync(join(root, own), "utf8")))
      note = `${own} raises no rule to "error", so Oxlint only warns and the gate lets everything through. For example: "categories": { "correctness": "error" }`;
  } else {
    if (name === "biome") config = { file: "biome.json", text: readFileSync(join(templatesDir, "biome.template.json"), "utf8") };
    if (name === "oxlint")
      // by default Oxlint only warns, and warnings pass the gate
      config = { file: ".oxlintrc.json", text: `${JSON.stringify({ categories: { correctness: "error" }, ignorePatterns: ["dist/**", ".foundary/**"] }, null, 2)}\n` };
    if (name === "eslint") {
      packages.push("@eslint/js");
      const tsVersion = installed("typescript");
      const ts = tsVersion && Number.parseInt(tsVersion, 10) < 7; // typescript-eslint refuses to load with 7
      if (ts) packages.push("typescript-eslint");
      else if (tsVersion || existsSync(join(root, "tsconfig.json")))
        note = "ESLint is set up for JavaScript only: typescript-eslint needs TypeScript 6 or older installed. Biome and Oxlint lint TypeScript as is";
      config = {
        file: "eslint.config.mjs",
        text: `import js from "@eslint/js";\n${ts ? 'import ts from "typescript-eslint";\n' : ""}\nexport default [\n  { ignores: ["**/dist/**", ".foundary/**"] },\n${flatJs(ts ? "js,mjs,cjs,jsx,ts,tsx,mts,cts" : "js,mjs,cjs,jsx")}${ts ? '  ...ts.configs.recommended.map((c) => ({ ...c, files: ["**/*.{ts,tsx,mts,cts}"] })),\n' : ""}];\n`,
      };
    }
  }
  return { packages: packages.filter((p) => !installed(p)), config, note };
}

/** Set `linter` in a foundary.config.js, keeping the rest of the file. Returns false when there is no place for it. */
export function writeLinter(file, name) {
  const src = readFileSync(file, "utf8");
  const value = JSON.stringify(linterName(name) ?? "none");
  const line = /^(\s*linter:\s*)(?:"[^"]*"|'[^']*'|null)/m;
  const next = line.test(src) ? src.replace(line, `$1${value}`) : src.replace(/^export default \{[^\n]*\n/m, (m) => `${m}  linter: ${value},\n`);
  if (next === src) return new RegExp(`^\\s*linter:\\s*${value}`, "m").test(src);
  writeFileSync(file, next);
  return true;
}
