# Code standards

Two kinds of rule live in this repo:

- **Mechanical rules** are enforced by tools: `biome.json` (format and lint), the TypeScript
  compiler, and `bun factory gate` (suppressions, focused or skipped tests, test budget, protected
  paths, affected tests). If a rule can be checked by a tool, it belongs there and not here.
- **Judgement rules** are below. They are for things a tool can't check.

When a judgement rule keeps being broken in the same way, turn it into a mechanical one (a Biome
rule or a gate check) and delete it from this page.

## Structure

- Code lives in the layer that owns it. Shared code goes in `packages/` only when two apps use it.
- One reason to change per module. If a file needs "and" to describe it, split it.
- Prefer plain functions and data. Add a class only when it holds state that must stay consistent.

## Naming

- Name things for what they mean in the domain, not how they're implemented
  (`unpaidInvoices`, not `filteredList`).
- Booleans read as questions: `isActive`, `hasAccess`, `canRetry`.

## Errors

- Fail loudly at boundaries (input parsing, I/O). Validate once, at the edge, then trust the types.
- Never swallow an error. Handle it, or let it propagate with context.
- User-facing messages say what happened and what to do, never a stack trace.

## Comments

- A comment says _why_, never _what_. The code says what.
- Delete comments that lie and code that is commented out.

## Tests

The suite exists to catch regressions cheaply. Every test should fail only when behaviour a user
or caller depends on breaks.

- **Acceptance tests come first.** Each acceptance criterion on a ticket becomes one test with
  `[spec]` in its name, asserting the outcome through the public interface.
  `test("[spec] signed-out user is redirected to /login", …)`
- **Assert outcomes, not implementation.** No private fields, no call counts on internal helpers,
  no full-object equality when only two fields matter.
- **Exact values only when the value is the requirement.** Totals, limits and formats are
  requirements. Generated ids and timestamps are not.
- **No snapshot assertions** unless the output format itself is the contract.
- **Properties beat examples** where they fit: "always sorted", "never negative", "round-trips".
- **Unit tests are for tricky logic**: parsing, money, dates, concurrency. Not for every function.
- **Change an existing test only when the behaviour it checks was meant to change**, and say so in
  the change summary.
- **Keep tests cheap.** Shared fixtures, no real network, no sleeps, heavy services mocked in unit
  tests. End-to-end checks belong to the snapshot sensors, not the unit suite.
- Each ticket has a test budget (the gate enforces it). Spend it on `[spec]` tests first.
