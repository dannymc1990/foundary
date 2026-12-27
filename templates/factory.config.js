// Software factory configuration. Everything here overrides node_modules/foundary/lib/config.js defaults —
// read that file for the full list of options and what each one does.
export default {
  mainBranch: "main",

  // "biome", "eslint", "oxlint" or "none". Runs in the gate, after each edit and in snapshots.
  // Change it with `bun factory init --linter`, which also installs it. For any other linter, set
  // gate.lint ({files}), standards.fileCheck and standards.fileFix ({file}) to its commands.
  linter: "none",

  // How many general workers run at once. Start with 2 and watch the report before raising it.
  workers: 2,

  // "review": finished work waits on a branch for you (`bun factory review / accept / reject`).
  // "auto":   merged into main as soon as it passes the gate. Run the factory in its own clone.
  mergeMode: "review",
  pushRemote: null, // e.g. "origin" to push main after each auto merge

  // Hard stop for the day once agent runs have cost this much (null = no limit).
  budget: { dailyUsd: 20 },

  queue: { maxOpen: 30, maxNewPerSensorPerRound: 4, maxAttempts: 3 },

  sensors: ["sensor-bugs", "sensor-ux", "sensor-health"],

  snapshot: {
    everyMerged: 3, // re-sense after this many merges…
    everyMinutes: 120, // …or this long
    // steps: [{ name: "tests", cmd: "bun test 2>&1 | tail -n 150" }], // default: tests, lint and typecheck
    // Screenshots + console errors for the UX sensor (needs `bun add -d playwright`).
    screens: null,
    // screens: { startCmd: "bun run dev", baseUrl: "http://localhost:3000", paths: ["/", "/login"], readyTimeoutMs: 60000 },
  },

  gate: {
    typecheck: "bunx tsc --noEmit",
    testBudget: 5,
    strictScope: false,
  },

  tests: {
    cmd: "bun test {files}",
    fullCmd: "bun test",
    chunkSize: 25, // test files per process — lower it if the suite is memory-hungry
  },

  standards: { doc: "docs/CODE_STANDARDS.md" },

  // Your markdown roadmap. `bun factory import` adds the next items as features, in order.
  // auto: true lets the loop top up by itself so `keep` roadmap features are always in flight.
  roadmap: { file: null, keep: 3, auto: false }, // e.g. { file: "docs/ROADMAP.md", keep: 3, auto: true }

  // Where the app under development runs (its dev server or preview URL). The dashboard's "Launch app"
  // button opens it in a new tab; null hides the button. The discover / setup agent fills it in.
  ui: { appUrl: null }, // e.g. { appUrl: "http://localhost:5173/" }

  // Must match the tier folders the scribe uses under .agents/atlas/.
  atlas: { dir: ".agents/atlas", tiers: ["shared", "api", "web"] },

  // Headless agent runner. The harness CLIs (harness.harnesses) and which one each kind of work and agent
  // runs on, with its model and effort args (harness.assign), are set on the dashboard's Settings page
  // (factory.settings.json).
  harness: {
    agentsDir: ".agents/agents",
    // Only inside a container/VM you're happy to let agents loose in.
    skipPermissions: false,
  },
};
