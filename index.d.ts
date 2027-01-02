// Generated from lib/properties.js by `bun run types`. Do not edit.

/** The type of foundary.config.js. */
export interface FactoryConfig {
  ui?: {
    /** Name of the app, shown at the top left of the dashboard. */
    appName?: string;
    /** `bun foundary run` also opens the dashboard. */
    auto?: boolean;
    /** The dashboard's port; the next free one is used if it is taken. */
    port?: number;
    /** Also serve the dashboard to your network, for a phone. */
    lan?: boolean;
    /** Where your app runs, for the dashboard's "Launch app" button, which works while the app is running. null: no button. */
    appUrl?: string | null;
    /** Logo beside the name: a URL, or an image path from the repo root. null: the name's first letter. */
    appImage?: string | null;
  };
  /** The branch finished work is merged into. */
  mainBranch?: string;
  /** Runs in the gate, after each edit and in snapshots. `bun foundary init --linter` changes and installs it. One of: biome, eslint, oxlint, none. */
  linter?: "biome" | "eslint" | "oxlint" | "none";
  /** General workers running at once. */
  workers?: number;
  /** review: finished work waits on a branch for you. auto: merged into main once it passes the gate. One of: review, auto. */
  mergeMode?: "review" | "auto";
  /** Push main to this remote after each auto merge. null: never push. */
  pushRemote?: string | null;
  /** Where the workers' checkouts live. {repo} is this folder's name. Keep it outside the repo so lint and test globs never see it. */
  worktreesDir?: string;
  /** Commands run in a fresh checkout before a worker starts. */
  worktreeSetup?: string[];
  /** How often the loop looks for work, in ms. */
  pollMs?: number;
  budget?: {
    /** Hard stop for the day once agent runs cost this much. null: no limit. */
    dailyUsd?: number | null;
  };
  queue?: {
    /** Sensors stop filing new tickets past this. */
    maxOpen?: number;
    /** New tickets per sensor per round. */
    maxNewPerSensorPerRound?: number;
    /** A ticket fails after this many attempts. */
    maxAttempts?: number;
    /** How alike (0 to 1) a new ticket must be to an open one to count as a duplicate. */
    dedupeThreshold?: number;
    /** The loop starts no new work while this many tickets wait for you (review, blocked or failed), and carries on by itself once you clear some. 0 never holds. */
    maxInterjections?: number;
  };
  /** The agents that look at each snapshot and file tickets. */
  sensors?: string[];
  snapshot?: {
    /** Off: sensors only run when you start a round (bun foundary sense). Merged tickets wait in verify until then. */
    auto?: boolean;
    /** Take a snapshot after this many merges… */
    everyMerged?: number;
    /** …or after this many minutes, if there are new commits or merged tickets to verify. */
    everyMinutes?: number;
    /** Snapshots to keep; older ones are deleted. */
    keep?: number;
    /** What a snapshot runs: [{ "name": "tests", "cmd": "bun test" }]. null: tests, plus lint and typecheck when those are on. */
    steps?: { name: string; cmd: string; timeoutMs?: number }[] | null;
    /** Screenshots for the UX sensor (needs Playwright): { "startCmd": "bun run dev", "baseUrl": "http://localhost:3000", "paths": ["/"], "readyTimeoutMs": 60000 }. null: no screenshots. */
    screens?: { startCmd: string; baseUrl: string; paths: string[]; readyTimeoutMs: number } | null;
  };
  gate?: {
    /** Lint command for changed files; {files} is replaced with them. null: the linter's own command. "": off. */
    lint?: string | null;
    /** Typecheck command. null: no typecheck. */
    typecheck?: string | null;
    /** Max new test cases per ticket (a ticket can raise its own). */
    testBudget?: number;
    /** Paths (globs) workers may never change. */
    protectedPaths?: string[];
    /** Generated files (globs) the gate puts back instead of failing on, such as a committed build. */
    revert?: string[];
    /** Added lines matching these regular expressions fail the gate. */
    forbiddenPatterns?: string[];
    /** Fail the gate (instead of warning) when a change touches files outside the ticket's area. */
    strictScope?: boolean;
    /** Times a worker may fix its own gate failures before the attempt counts as failed. */
    retries?: number;
    /** Paths (globs) the gate ignores entirely. */
    ignore?: string[];
  };
  tests?: {
    /** Test command for the affected tests; {files} is replaced with them. */
    cmd?: string;
    /** Command for the whole test suite. */
    fullCmd?: string;
    /** What counts as a test file. */
    globs?: string[];
    /** Test files per process. Lower it if the suite uses a lot of memory. */
    chunkSize?: number;
    /** Files whose change runs the whole suite. */
    fullSuiteTriggers?: string[];
    /** Time limit for a test run, in ms. */
    timeoutMs?: number;
  };
  standards?: {
    /** Your code standards, named in every ticket. */
    doc?: string;
    /** File types that count as code. */
    codeExtensions?: string[];
    /** Command that fixes a file after an agent edits it; {file} is replaced with it. null: the linter's own command. "": off. */
    fileFix?: string | null;
    /** Command that checks a file after an agent edits it; {file} is replaced with it. null: the linter's own command. "": off. */
    fileCheck?: string | null;
  };
  atlas?: {
    /** Where the scribe keeps its notes on how the code works. */
    dir?: string;
    /** The atlas's folders: one per part of the codebase. */
    tiers?: string[];
  };
  scribe?: {
    /** The agent that answers questions about the codebase. */
    agent?: string;
    /** How alike (0 to 1) a question must be to an earlier one to reuse its answer. */
    cacheThreshold?: number;
    /** How long a question waits for the scribe to be free, in ms. */
    lockTimeoutMs?: number;
  };
  harness?: {
    /** Kind of agent CLI used when nothing is assigned. One of: claude, agy, custom. */
    provider?: "claude" | "agy" | "custom";
    /** The agent CLIs you have, as name=exe: a command on PATH or a full path. QA must run on another kind than coding. */
    harnesses?: { name: string; exe: string }[];
    assign?: {
      /** Coding & logic (workers on code tickets): a harness name, then any CLI args, such as `Claude --model sonnet`. */
      coding?: { harness: string; args: string };
      /** Visual (workers on UI, artwork, sound and graphics tickets): a harness name, then any CLI args, such as `Claude --model sonnet`. */
      visual?: { harness: string; args: string };
      /** QA (the sensors; must differ from coding & logic): a harness name, then any CLI args, such as `Claude --model sonnet`. */
      qa?: { harness: string; args: string };
      /** Foreman (splits features into tickets): a harness name, then any CLI args, such as `Claude --model sonnet`. null: same as coding. */
      foreman?: { harness: string; args: string } | null;
      /** Gardener (prunes the test suite): a harness name, then any CLI args, such as `Claude --model sonnet`. null: same as coding. */
      gardener?: { harness: string; args: string } | null;
      /** Monitor (tunes the ticket context from the factory report): a harness name, then any CLI args, such as `Claude --model sonnet`. null: same as coding. */
      monitor?: { harness: string; args: string } | null;
      /** Scribe (answers questions, writes docs and comments): a harness name, then any CLI args, such as `Claude --model sonnet`. null: same as coding. */
      scribe?: { harness: string; args: string } | null;
      /** Bug sensor (files defects from tests, lint and console output): a harness name, then any CLI args, such as `Claude --model sonnet`. null: same as qa. */
      "sensor-bugs"?: { harness: string; args: string } | null;
      /** UX sensor (judges screenshots and copy): a harness name, then any CLI args, such as `Claude --model sonnet`. null: same as qa. */
      "sensor-ux"?: { harness: string; args: string } | null;
      /** Health sensor (tracks codebase health trends): a harness name, then any CLI args, such as `Claude --model sonnet`. null: same as qa. */
      "sensor-health"?: { harness: string; args: string } | null;
    };
    /** Where the agents' instructions are. */
    agentsDir?: string;
    /** Let agents run anything without asking. Only inside a container or VM. */
    skipPermissions?: boolean;
    /** Time limit for one agent run, in ms. */
    timeoutMs?: number;
    maxTurns?: {
      /** Most turns a worker run may take. */
      worker?: number;
      /** Most turns a sensor run may take. */
      sensor?: number;
      /** Most turns a foreman run may take. */
      foreman?: number;
      /** Most turns a monitor run may take. */
      monitor?: number;
      /** Most turns a gardener run may take. */
      gardener?: number;
      /** Most turns a scribe run may take. */
      scribe?: number;
    };
    /** Model per agent, when its assignment names none: { "worker": "sonnet" }. */
    models?: Record<string, string>;
    /** Added to every worker's allowed commands/tools from its next run. A plain command such as git rebase becomes Bash(git rebase:*); a full rule such as Bash(npm run build) or WebFetch is kept as written. */
    allowWorker?: string[];
    bash?: {
      /** Commands a worker agent may run. */
      worker?: string[];
      /** Commands a sensor agent may run. */
      sensor?: string[];
      /** Commands a readonly agent may run. */
      readonly?: string[];
      /** Commands a monitor agent may run. */
      monitor?: string[];
      /** Commands a scribe agent may run. */
      scribe?: string[];
      /** Commands a discover agent may run. */
      discover?: string[];
    };
    providers?: {
      claude?: {
        /** Claude Code: USD per million tokens by model, only for runs that report no cost. */
        pricing?: Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }>;
        /** How long Claude keeps an agent's context cached. 5m is cheapest for agents that keep working; 1h costs more to write and only pays off with long waits between calls. auto: Claude Code decides. One of: 5m, 1h, auto. */
        cacheTtl?: "5m" | "1h" | "auto";
        /** On: agents also load your personal Claude settings, plugins, skills and MCP servers, which adds to the cost of every run. Off: only this repo's. Your personal default model isn't read either, so name one with --model in the assignments' args. */
        userSetup?: boolean;
      };
      agy?: {
        /** Antigravity's --mode. In auto, the factory's hook limits commands to the lists above. */
        mode?: string;
        /** Run Antigravity in its sandbox. */
        sandbox?: boolean;
        /** Antigravity's input tokens already count cache reads. */
        inputIncludesCache?: boolean;
        /** Antigravity: USD per million tokens by model-name prefix; * is any other. Check ai.google.dev/pricing. */
        pricing?: Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }>;
      };
    };
  };
  monitor?: {
    /** Merges between monitor runs (1 = after every merge). */
    everyCompleted?: number;
    /** Days of history the factory report covers. */
    windowDays?: number;
    /** Times a question must be asked before the report lists it as repeated. */
    repeatClusterMin?: number;
  };
  checks?: {
    /** standard: sensors file any real issue they find. lax: only a crash, a major visual fault, a performance problem or a security issue files a ticket or fails a merged ticket; nitpicks are ignored. One of: standard, lax. */
    strictness?: "standard" | "lax";
  };
  roadmap?: {
    /** Markdown roadmap that `bun foundary import` adds features from. null: no roadmap. */
    file?: string | null;
    /** Roadmap features in flight. */
    keep?: number;
    /** Import from the roadmap automatically. */
    auto?: boolean;
  };
  shots?: {
    /** The built page `bun foundary shot` takes screenshots of. */
    html?: string;
    /** Page path to open, with any URL parameters. null: the page above. */
    path?: string | null;
    /** JavaScript that is true once the app has drawn. null: don't wait for anything. */
    ready?: string | null;
    /** How long to wait for that, in ms. */
    readyTimeoutMs?: number;
    /** Extra wait before the first step, in ms. */
    settleMs?: number;
    /** Steps run before every screenshot, such as `click,wait:500` to close a dialog. null: no steps. */
    prelude?: string | null;
    /** Screenshot width. */
    width?: number;
    /** Screenshot height. */
    height?: number;
    /** Pretend the page got pointer lock, which headless browsers never grant. */
    fakePointerLock?: boolean;
  };
}
