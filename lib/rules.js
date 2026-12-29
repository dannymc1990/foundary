// The factory's own rules for workers, sent with every worker prompt straight from the installed package.
// Agent files and .agents/context are copied into a repo once and are the repo's from then on, so a rule
// that depends on how this version of the factory behaves belongs here: updating the package updates it.
// Every line costs tokens on every run: only what the factory itself relies on.

export const workerRules = (main) => `
## Factory rules
These come from the installed factory. Where the context, the notes or your instructions say otherwise, these win.
- Never rebase, merge or cherry-pick, and don't block because the branch is behind ${main} or conflicts with it: the factory rebases finished work onto ${main} and has conflicts resolved then.
- If ${main} already does what the ticket asks, that is not a block: change nothing, end with \`"status": "done"\`, and say so in the summary, naming the commit and how you checked each criterion. The factory confirms it and closes the ticket.
- \`followups\` entries are objects with a \`title\` and a non-empty \`acceptance\` list, never plain strings: anything else is rejected and lost.`;
