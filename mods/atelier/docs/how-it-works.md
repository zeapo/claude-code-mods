# How atelier works

This page is the long version of the [README](../README.md): what happens at each step of a session, what the band and the board show, and the known limits.

## Step by step

1. `/atelier on` makes the main loop the design lead for the session. It
   is given its brief once, and each of your messages then carries one line
   saying where things stand, a line for each run under way. Without the command the session is an ordinary
   one, and effort-router acts as usual. With it, effort-router turns itself off for
   as long as atelier is on.
2. **Design.** The lead works the design out with you and writes it to
   `.atelier/specs/<slug>.md`, with the other artifacts of the design beside it in
   `.atelier/specs/<slug>/`: diagrams, the decisions taken and what was rejected,
   the questions still open. It dispatches agents of the teams of its stage
   (`atelier:critic`, and any team of your own at `design`) when the design is
   complex or when you ask, more of them for a harder design, and brings back
   what they find. A `design` team's `min` is how many of its agents a spec must
   have been through before a run can start; its `max` is how many may read at
   once.
3. **Contract.** The spec ends with an interface contract cut into tasks: for
   each, the names, the signatures and the behaviour, and for each team that
   writes its files. Teams that cannot talk only meet if the contract is exact. A task
   is one card of the board.
4. **Run.** The lead calls `start` with the spec, and the tasks where a
   stage hands them out; you are asked to allow it, as for any tool that
   writes. Inside a git repository the run works in a git worktree of its
   own, on a branch of its own, while you and the lead stay in your folder
   (see [Worktrees and the stack](worktrees.md)). Several runs may
   be under way at once, one per layer, up to `max_runs` (3 by default): the
   lead starts another while one goes on when you ask for it. A run outside
   git works in your folder, and goes alone. The run goes
   through the stages after `design` in their order,
   the mod moving it from one to the next: the lead does not drive it. Each
   time a stage works it is given the spec and the reports of the stages
   before it, and ends with a report and a verdict. Who works in a stage
   follows its kind:
   - **An orchestrator** (`build`): an agent of the stage's own,
     `atelier:orchestrator-<stage>`, dispatches the stage's teams, each
     agent given the spec and its own files of its tasks. It chooses how many
     agents a team gets, within the team's `min` and `max`, sends a team
     what it left undone, and ends with the stage's report.
   - **Every team at once** (`review`): the mod starts each team's agents,
     one per angle, all on the same input, and the stage's report is theirs
     once all have reported.
   - **A command** (`tests`): the mod runs it; exit 0 passes. The built-in
     `tests` runs `test.command` and each team's own.
5. **Returns.** A stage may send what fails back to an earlier one, a number
   of times in a run: the tests send their output back to `build` up to
   `max_rounds` times, then ask you whether to retry, continue or stop; the
   review sends what is to fix back to `build` once, then goes on. The run
   goes through every stage from there again. The orchestrator of the stage
   sent back to is woken with what came back: it knows the tasks and which
   agent holds which, so it finds the task at fault and has its team fix it.
   One that cannot be woken is replaced by a new one, told what came back.
6. **Questions.** What the spec does not settle goes up to the lead as a
   message, while the orchestrator waits; a stage whose returns are used, or
   that keeps what takes a decision until it is taken (`decisions: now`),
   asks the same way while the run waits. The lead answers from the spec or
   asks you. You stay free to talk to the lead the whole time. A question's
   id (`q1`, `q2`, ...) is the session's, whatever the run, and its
   message names the run and its layer.
7. **End.** When a run is done, or stops, one message reaches the lead, naming
   the run and its layer:
   each stage's report in short, what it sent back and how many times, what
   is still to fix, and what was kept for your decision. The reviewers sort
   what they find under two headings, and the mod reads their reports by
   them:
   - **To fix** goes back to the build: what the spec or the project's
     conventions already settle, so that nobody has anything to decide.
   - **To decide** is kept for you: a spec that is wrong or silent, the
     design, a change of behaviour, a trade-off, a matter of taste. In doubt
     a finding goes here. Text before the headings is the reviewer's report,
     and neither.

   The lead goes through it with you. A fix that takes a decision is a new
   run on the tasks concerned. A run that is done in a worktree has its work
   committed on its branch first, and the message says where.

The teams are kept apart by hooks, not by their prompts alone:

- No agent of a run can message another agent, and none can start one.
- No team of a run can write a path another team owns. A team owns the globs
  of its `paths` and the files its tasks give it; a path several teams claim
  goes to the one declared last, so a test beside the code is a test. What a
  team finds wrong in another's file goes in its report. A team with no
  `paths` reads, and writes nothing.
- No agent of a run writes `.atelier/runs/`.
- An agent of a run in a worktree writes in that worktree alone: its own
  run's, whatever other runs are under way.

Reading is open: every agent can read every file of the project. The teams
are kept apart by what they can say to each other, not by what they can see.
The write guard is on the file tools; a shell command is not judged.

A run's agents work in the background, so by default the file edits of a team that writes
are accepted without a question (`permission_mode: acceptEdits`), each held to
its team's files by the guards above; you allow the run itself when the lead
starts it. Set `permission_mode: default` on a team to be asked instead.

An orchestrator reads files but writes none, and works with the teams of its
own stage alone: it acts through its own tools, `dispatch`, `feedback`,
`escalate`, and `mark` where its teams write. It runs no tests and starts
no other stage: the mod moves the run on once it has reported.

## What it shows

While atelier is on, two rows sit above the prompt: who you are talking to
and on what, then where the work stands, along the config's stages, with a
return under way.

```
 ATELIER  design lead · #123 Retry policy for the HTTP client · ⎇ atelier/retry
✓ design ─ ● build ─ ○ tests ─ ○ review ─ ○ done   ↺ tests sent back to build, round 2 of 3   ▰▰▰▱▱▱▱▱▱▱ 2/7 green · 2 failing · 3 agents at work · 1 question for you
```

With several runs under way, each has a row of its own, led by its layer, up
to three, then how many more:

```
 ATELIER  design lead · #123 Retry policy for the HTTP client
retry  ✓ design ─ ● build ─ ○ tests ─ ○ review ─ ○ done   ▰▰▰▱▱▱▱▱▱▱ 2/7 green · 3 agents at work
backoff  ✓ design ─ ✓ build ─ ● tests ─ ○ review ─ ○ done   ▰▰▰▰▰▱▱▱▱▱ 2/4 green · 1 question for you
```

The subject is the lead's to keep true: it sets it as soon as it knows what
the session is about, with the issue, ticket or branch when there is one, and
again when it changes. `/atelier focus` sets it by hand.

`/atelier board` opens `.atelier/runs/board.html`, a page the mod rewrites at
each change and that reloads by itself. The stack is on top, then a block for
each run, those under way first and open, then the last ones that ended
(eight are kept), each a link away from the top of the page. A run's block
has the steps and a return under way, a
progress bar, one column per state (Backlog, In progress, Ready to test,
Failing, Passing, Blocked) with a card per task showing each team's progress
and how many rounds of feedback it took, then the questions, what the run
changed, the agents with their stage and what they are on, the **Stages**
(each time a stage worked: where the run came from, its result, what came of
it, its report) and the activity log.

**Changes** lists every file that differs from the working tree as it was
when the run started, with the team that owns it, its tasks and its added and
removed lines; a file opens on its diff. For a run in a worktree, it is that
worktree that is read, each run's its own. It is read again every ten seconds
while the run is under way and each time an agent reports. Files you had changed
before the run are not in it, and what you change during the run is. The whole
diff is in `.atelier/runs/<run>/changes.diff`.

In the **activity** log, an entry that started or woke an agent ends with
`[+]`: it opens on what the agent was given, its team's instructions and the
message with the spec, its tasks and its files. An agent's report, a
command's output, a question and the run's last message open the same way on
their text. The files are in `.atelier/runs/<run>/messages/`.

The same state is in `.atelier/runs/<run>/state.json`, and the run's last
message in `.atelier/runs/<run>/report.md`.

## Limits

- A run holds across a reload of the mod: where it stands (the stage, each
  time a stage worked, the returns, the agents and the questions) is in the
  session's state, and the session's timer moves it on from there. Its agents
  report to the hooks of the reloaded mod as before. What lives in the module
  alone is lost: an orchestrator's tool call that waits on its agents or on an
  answer then answers at `agent_timeout_minutes`; a command that was running
  runs again from the start, and its first result is dropped; an agent the mod
  was about to start, and had not recorded, is started again. A run an earlier
  version of the mod left under way is marked stopped as the mod loads.
- The command stages of two runs may run at the same time, each in its own
  worktree. What they share outside it (a port, a database, a cache) is the
  project's to keep apart.
- With a team in `permission_mode: default` (or `plan`, `dontAsk`,
  `auto`), the write asks of its background agents in a worktree outside the
  project reach you, or the session's rules, as they do elsewhere: atelier
  answers a read for any agent of a run, and a write only for a team that
  accepts edits.
- Each agent of a run is started in its worktree. Where Claude Code refuses to
  start an agent in that folder (a permission rule, a folder it does not
  allow), the agent fails to start as any agent can, and the run goes on from
  there as it would. `worktree.enabled: false` keeps the runs in your folder.
- The commit at the end of a run is made with the repository's git hooks off:
  a `pre-commit` or `commit-msg` hook does not run on it.
- The write guard holds the agents of a run to its worktree through the file
  tools; a shell command is not judged.
- With the default `worktree.dir`, the worktrees are under your folder. A tool
  that walks it without reading `.gitignore` sees them; `worktree.dir` can
  place them elsewhere, as `../myapp-worktrees`.
- The board's Changes need a git repository: elsewhere the section is left
  out. An untracked file over 1 MB is not in it, nor is a file git ignores.
- A tool of the orchestrator's that waits on agents does so beside a `sleep`
  process, which the engine does not count against the tool's ten seconds.
  Where there is no `sleep` to run, the wait is cut and the orchestrator
  follows the run through `status` instead.
- A run spends many agents' worth of tokens; the teams' `max`, models and
  efforts are where to hold that down.
