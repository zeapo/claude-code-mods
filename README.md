# claude-code-mods

Mods for Claude Code. A mod is a plugin with a hooks module: it changes how
Claude Code behaves or what it shows. Each folder under `mods/` is one mod,
and this repository is a plugin marketplace listing each of them.

## Install

Each mod is installed on its own, by its name. Type this at the prompt of a
Claude Code session:

```
/plugin install effort-router --marketplace zeapo/claude-code-mods
```

Claude Code asks to add the `zeapo/claude-code-mods` marketplace, then for a
scope (where the mod is enabled). Then start a new session. Any mod listed
under [Mods](#mods) installs the same way, with its own name in place of
`effort-router`.

### Updating

```sh
claude plugin update effort-router
```

Then start a new session.

### Working on a mod from a clone

To run a mod from a clone of this repository instead of its published copy,
load its folder for one session; the session reloads the mod each time one of
its files is saved:

```sh
claude --plugin-dir mods/effort-router
```

To run it from the clone in every session, add the clone as the marketplace
and install the mod from it:

```sh
claude plugin marketplace add /path/to/the/clone
claude plugin install effort-router@claude-code-mods
```

The mod is then read from the clone itself, and `/reload-plugins` picks up an
edit.

## Mods

| Mod | What it does |
| --- | --- |
| [`effort-router`](#effort-router) | Runs the main loop at low effort on discussion, at xhigh effort on design and at high effort on implementation, which it hands to an implementer agent. |
| [`atelier`](#atelier) | Turns a session into a software factory: the main loop is your design lead, and a run goes through stages like a CI pipeline (build, tests, review), each able to send the run back to an earlier one, until one message brings you what it found. |

## effort-router

For each message you send, effort-router decides whether it is discussion
(`chat`), design work done before any code is changed (`design`: brainstorming
an approach, weighing trade-offs, writing or reviewing a plan or spec) or
implementation (`impl`), and sets the effort of the main loop to match: low for
discussion, xhigh for design, high for implementation. The main loop keeps one
model throughout; only its effort changes. On implementation it also asks the
main model to direct the work without reading the code: it briefs an
implementer agent running on a second model, which finds and reads the code
itself, and goes by that agent's report. The code is in
[`mods/effort-router`](mods/effort-router).

<p align="center"><img src="mods/effort-router/assets/router.svg" alt="Railway diagram of effort-router. A message either takes a bypass (a pinned mode, or a bare approval while in impl) or stops at the classifier, which sets a switch to one of three lines: the chat line, where the main loop runs at low effort, the design line, where it runs at xhigh effort, or the impl line, where it runs at high effort and hands the change to an implementer agent on a siding. An unsure answer, a timeout or a failure leaves the switch where it was. A board at the bottom shows the band above the prompt." width="100%"></p>

### How it works

1. A slash command, a notification or an empty prompt is passed through as is,
   and the mode stays as it was.
2. If the mode is pinned with `/route chat`, `/route design` or `/route impl`,
   the pin decides, with no model call.
3. If the mode is `impl` and the message is a bare approval (`ok`, `vas-y`,
   `go ahead` and the like), it stays `impl`, with no model call.
4. Otherwise a classifier (`haiku` at low effort) reads the message, the end of
   the assistant's last answer and the current mode, and replies with one of
   the three modes and its confidence, such as `chat 0.92`, usually within a
   few seconds. A request to plan or design a change without asking for it to
   be made is `design`; a factual question is `chat`, even on a technical
   topic. At a confidence of 0.6 or more the mode becomes its answer. Below
   that, after a 6 second timeout, or on a failure, the mode in force is kept.
   A new session starts in `impl`.
5. The mode sets the effort of every request of the main loop: `chat` runs at
   low effort, `design` at xhigh effort, `impl` at high effort. Its model is
   never changed. Only the main loop of a session whose model id contains
   `main_model` is routed. Subagents keep their own model and effort, and so
   does an effort you raised past high (`/effort xhigh`, ultrathink); a
   session at high runs at xhigh in `design`.
6. Only in `impl`, with `delegate` on, the message gets a note telling the main
   model to act as orchestrator and keep the code out of its own context,
   which it pays for again on every request. It briefs the
   `effort-router:implementer` agent (on `sub_model` at `impl_sub_effort`,
   opus at high effort by default, unless the call names another effort) the
   way you would brief it: the goal, what done looks like, the constraints and
   how to verify, not the edits. The implementer finds and reads the code
   itself. Afterwards the main model goes by the implementer's report and
   looks at the diff only where the report leaves a doubt. An edit of a line
   or two in code already in the conversation it may make itself.

### Commands

`/route` shows the mode, the classifier's timings and outcomes, how the last
message was routed, what the main loop's last request went out with, and the
settings. `/route chat`, `/route design` or `/route impl` pins the mode;
`/route auto` goes back to choosing it per message.

### What it shows

A row in the band above the prompt shows the mode, the model and effort the
main loop's last request in that mode went out with, and how the last message
was routed. Before that first request it shows the effort the mode asks for.
An effort you raised past high shows as it went out.

```
● chat · fable-5-2 · low · classifier: chat 0.92 in 1840 ms
● design · fable-5-2 · xhigh · classifier: design 0.88 in 1510 ms
● impl · fable-5-2 · high · classifier unsure: chat 0.55 < 0.6, kept impl
● impl · fable-5-2 · high · classifier timed out (6000 ms), kept impl
○ not routed · opus-5-5 · only models matching "fable"
```

The first two messages were decided by the classifier. The third got an answer
below the minimum confidence and the fourth no answer in time: both kept the
mode in force, and that part of the row shows in the warning colour. A pinned
mode shows `(pinned)` after the effort. With `verbose` off, the row stops
after the effort.

The last row is a session whose model does not contain `main_model`: its
messages go through untouched, with no classifier call and no note, and the
row follows a switch of model with `/model`.

### Options

Each option is a row in `/config`; a change reloads the mod. They are stored in
`~/.claude/settings.json` under `pluginConfigs["effort-router"].options`.

Two models, and an effort for each mode they run in. With the defaults:

| | `chat` | `design` | `impl` |
| --- | --- | --- | --- |
| Main loop (`main_model`, `fable`) | low | xhigh | high |
| Implementer (`sub_model`, `opus`) | | | high |

| Option | Default | Meaning |
| --- | --- | --- |
| `main_model` | `fable` | Model of the main loop. Only a session whose model id contains this text is routed, and the mod never changes its model; empty routes a session on any model |
| `sub_model` | `opus` | Model of the implementer agent, which does the code changes in impl: an alias or a full id. Other subagents keep their own models |
| `chat_main_effort` | `low` | Effort of the main loop on a discussion message |
| `design_main_effort` | `xhigh` | Effort of the main loop on a design message |
| `impl_main_effort` | `high` | Effort of the main loop on an implementation message |
| `impl_sub_effort` | `high` | Default effort of the implementer agent; the main model may pass another on a call |
| `classifier_model` | `haiku` | Model that decides chat, design or impl for each message: an alias or a full id |
| `classifier_timeout_ms` | `6000` | How long the classifier may take before the mode in force is kept |
| `classifier_min_confidence` | `0.6` | Confidence from 0 to 1 the classifier must give its answer for the mode to change. An answer below it keeps the mode in force; 0 accepts every answer |
| `delegate` | `true` | On an implementation message, tell the main model to hand the code changes to the implementer agent. Off: only the effort changes |
| `verbose` | `true` | Show in the band how the last message was routed. Off: the band shows the mode, model and effort only; `/route` still reports it |

Efforts are `low`, `medium`, `high`, `xhigh` or `max`; models are an alias
(`haiku`, `sonnet`, `opus`) or a full id. The main loop's model is never
changed, so its prompt cache is kept across modes. The sub model runs the
implementer and nothing else: other subagents (Explore, general-purpose, a
reviewer) keep their own model and effort.

## atelier

atelier turns a session into a small software factory. You talk to one agent,
the design lead, which is the main loop. It brainstorms with you, writes the
design down as a spec and calls in critics when the design deserves a second
opinion. Once you agree to the spec, a run takes it through the stages of the
workflow in the background, as a CI runner goes through its jobs. At the
build, an orchestrator hands the tasks to teams that cannot talk to each
other: implementers write the code and never the tests, testers write the
tests from the same spec, at the same time, and never the code. The tests
run next; when they fail, their output goes back to the build. Then
reviewers read the result and sort what they find: what is to fix goes back
to the build once, and what takes a decision is kept for you. One message
brings the lead what each stage found. The code is in [`mods/atelier`](mods/atelier).

<p align="center"><img src="mods/atelier/assets/atelier.svg" alt="Floor plan of atelier, in three rooms. Above them, outside all three, is the workflow file, .atelier/atelier.yml: yours, not the design lead's, read by atelier and followed by every room: the stages, teams, agents, models, rounds and the tests command. In the design room you talk to the design lead, the main loop, which writes a spec ending in a contract cut into tasks and calls in critics on it before any run. The lead starts the run, which the mod moves through build, tests and review. In the build room an orchestrator works in the background: it dispatches implementers, who write the code, and testers, who write the tests from the same contract, both at once and behind a glass partition: no messages between the teams, no writing the other's files, reading is open. It runs no tests. Both teams end at the tests, a command the mod runs. A failure's output goes back to the build, where the orchestrator finds the task at fault and wakes its team, up to max_rounds times; then the lead asks you to retry, continue or stop. A pass goes on to the review room. Questions go up from the orchestrator to the lead and answers come down. The reviewers sort what they find: what is to fix goes back to the build once, and what is to decide is kept for you. At the end, one message brings the lead each stage's report and what is to decide. A panel at the bottom shows the band above the prompt, with the stages and a return under way, and the board." width="100%"></p>

### How it works

1. `/atelier on` makes the main loop the design lead for the session. It
   is given its brief once, and each of your messages then carries one line
   saying where things stand, a line for each run under way. Without the command the session is an ordinary
   one, and effort-router acts as usual.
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
   (see [Worktrees and the stack](#worktrees-and-the-stack)). Several runs may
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

### Commands

| Command | What it does |
| --- | --- |
| `/atelier on` | The main loop becomes the design lead for this session. It answers with the config in force and the test command, as `init`, `use` and `reload` do; `/atelier status` has the rest |
| `/atelier off` | Back to an ordinary session; a run under way goes on |
| `/atelier`, `/atelier status` | The subject, the teams, the stack, then each run under way: the stage it is at, each task, the agents running, the questions waiting; then the last run that ended, in short |
| `/atelier board` | Opens the board in the browser |
| `/atelier focus [#ref] [title]` | Sets the subject the band shows; alone, clears it |
| `/atelier init` | Writes `.atelier/atelier.yml` from the toolchains found in the project, and `.atelier/.gitignore`. An existing file is left alone; `/atelier init force` writes it again |
| `/atelier edit` | Opens the workflow editor in the browser, to see the run your configs make and change them (see [The workflow editor](#the-workflow-editor)) |
| `/atelier use [name]` | Alone, lists your global configs and the one this repository uses. With a name, chooses it for the repository, in every worktree that has no file of its own; `use default` goes back |
| `/atelier save [name]` | Keeps as the global config `<name>` what the project's `.atelier/atelier.yml` sets of your own (models, efforts, agent counts), and uses it for this repository; with no project file, or nothing of the kind in it, writes a starter. Alone, writes `default`. `save <name> force` writes over an existing one |
| `/atelier reload` | Reads the config again |
| `/atelier stop [run\|layer\|all]` | Stops the run under way, and its last message reaches the lead: an orchestrator at work is told at its next tool call; an agent mid-task finishes its turn. With several under way, `stop <run id or layer>` stops one and `stop all` stops them all, each with its last message; `stop` alone lists them |
| `/atelier drop <layer> [force]` | Removes a layer's worktree after its `teardown`, keeps its branch, and takes the layer out of the stack. Refused while one of the runs under way works in it, while a layer is stacked on it, and, without `force`, while its worktree has uncommitted changes or its `teardown` fails |

### What it shows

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

### The workflow editor

`/atelier edit` opens the configs in the browser. On the left are the
configs there are: the project's `.atelier/atelier.yml`, then your global
ones. In the middle is the run the one you pick makes, as a graph of its
stages and teams. Click a node and its settings open in a panel at the
bottom; saving writes them to the file.

- It needs Node 22.18 or later, as `node` on the `PATH`. The page is served
  by a small server shipped with the mod, which reads and writes the files
  with the mod's own code, so the page and a run read a config the same way.
- The page is local: served on 127.0.0.1, to this machine alone, for as long
  as it is used. The server ends ten minutes after the page was last open, or
  with the session; a second `/atelier edit` starts a fresh one.
- Saving rewrites the file from what the editor holds, so comments in the
  file are lost. A run reads the config as it starts; `/atelier reload` reads
  it now.
- A global config only holds the keys set in it: the editor shows what the
  others fall back to, read off the project, and does not write them.

### Options

A project needs no setup: with no config file, `/atelier on` reads the
project's toolchains off its manifests and sets the tests, the paths and the
tester teams from them (see [Detection](#detection)). `/atelier init` writes
that same config to `.atelier/atelier.yml`, with every key and what it means,
for you to change; from then on the file is what counts. The mod has no row
in `/config`. The file and `.atelier/specs/` are meant to be committed;
`.atelier/runs/` and `.atelier/worktrees/` are kept out of git by a `.atelier/.gitignore` the mod writes. A key left out keeps its default, and a
key or value the mod cannot read is named by `/atelier status`.

| Key | Default | Meaning |
| --- | --- | --- |
| `test.command` | detected | Runs the tests at the `tests` stage, through `sh -c` from the project's root, then each team's own. With none here and none on a team, a run whose `tests` has nothing to run is refused, and the lead asks you for the command |
| `test.timeout_seconds` | `600` | How long a command stage waits for each command; ten minutes at most |
| `max_rounds` | `3` | How many times the built-in `tests` may send the run back to `build`, where its entry in `stages` sets no `rounds` |
| `agent_timeout_minutes` | `60` | How long a stage waits for one agent's report: an orchestrator's call on its agents, and a stage with no orchestrator, which gives the agent up past it |
| `max_runs` | `3` | How many runs may be under way at once in a session, from 1 to 8, each in a layer of its own and one to a layer. A start past it is refused, naming the runs under way. A run in the session's folder (outside git, or with `worktree.enabled: false`) goes alone |
| `board.refresh_seconds` | `3` | How often the board reloads |
| `lead.prompt` | empty | Added to the design lead's brief. Its model and effort are the session's |
| `lead.artifact` | `false` | `true`: the lead publishes each design as an artifact, a page you can open, comment on and share, when the session has a tool that publishes one, and keeps it up to date. The spec file stays what the teams are given |
| `orchestrator` | | `model`, `effort`, `prompt`, `permission_mode`, `skills`, as for a team: what the orchestrator of every stage that has one starts from. `skills` is none by default |
| `worktree.enabled` | `true` | Inside a git repository, each run works in a worktree of its own (see [Worktrees and the stack](#worktrees-and-the-stack)). `false`: in the session's folder |
| `worktree.dir` | `.atelier/worktrees` | Where the mod makes the worktrees, from the project's root, one folder per layer |
| `worktree.branch` | `atelier/{name}` | A layer's branch; `{name}`, the layer's name, must be in it |
| `worktree.create` | empty | A command that makes the worktree in place of `git worktree add` |
| `worktree.setup` | empty | A command run once in a new worktree |
| `worktree.teardown` | empty | A command run in a worktree before `/atelier drop` removes it |
| `worktree.timeout_seconds` | `600` | How long each of those commands, and `git worktree add`, may run; ten minutes at most |
| `stages` | `design`, `build`, `tests`, `review` | The stages a run goes through, in order; see **Stages** below |
| `teams.<name>` | | One team; see below |

**Global configs.** A config can also live outside any project, in
`~/.claude/atelier/<name>.yml` (under `CLAUDE_CONFIG_DIR` when that is set),
so that a new worktree, or a project you never ran `init` in, is set up your
way. It applies only where the project has no `.atelier/atelier.yml`: what
atelier reads off the project comes first, and the global file is laid over
it. So it need hold only what is yours rather than the project's: models,
efforts, how many agents, extra instructions. A key it leaves out is left as
the project has it.

- `default.yml` applies to every such project.
- `/atelier use <name>` chooses another one for the repository. The choice
  is kept with the repository, not with the folder, so every worktree of it
  has it. `/atelier use default` goes back.
- `/atelier save <name>` writes one from the project's own file: the models,
  efforts, agent counts, permission modes, rounds, timeouts,
  `lead.artifact`, `stages` and the `worktree` keys it sets apart from the defaults, for the
  orchestrator and the four built-in teams. The
  project's paths, test commands, prompts and teams of its own are left out,
  so the file fits any project; add them by hand if you want them everywhere.
  With no project file, or one that sets none of these, it writes a starter
  with every key commented out.
- Where a project has one tester team per toolchain, what the global file
  says of `testers` goes to each of them: `model`, `effort`,
  `permission_mode`, `min`, `max`, `tools`, `disallowed_tools`, `skills`,
  `claude_md`, and its `prompt`, added to theirs. Their paths and tests stay their own.

`/atelier status` names the files in force.

A team works at one stage. Four ship with the mod, and any other name under
`teams` is a team of your own: it either extends one of the four
(`extends: testers`) or has a `stage` and a `prompt` of its own:

| Team | Stage | `min`-`max` | Model | Effort | What it does |
| --- | --- | --- | --- | --- | --- |
| `critics` | design | 0-3 | opus | medium | Challenge the spec, one angle each: feasibility, simplicity, contract |
| `implementers` | build | 1-2 | opus | medium | Write the code of every task, never the tests |
| `testers` | build | 1-2 | opus | medium | Write the tests of every task, never the code |
| `reviewers` | review | 1-3 | fable | medium | Read the result, one angle each: spec, correctness, tests |

Every agent works from a spec or a contract that is already exact, and a run
waits on its slowest agent, so they all run at medium effort, the
orchestrator included. They run on opus, but for the reviewers: what they let
through is what you get, so they run on fable.

| Team key | Meaning |
| --- | --- |
| `stage` | The name of a stage of `stages`, any but a command. Fixed for the four built-in teams; a team that extends one may move to any other (`extends: reviewers`, `stage: qa`) |
| `extends` | For a team of your own: the built-in team whose stage, instructions and bounds it takes, with its own `paths`, and its `prompt` added. This is how a project has one tester team per toolchain |
| `min`, `max` | The fewest and the most agents of the team at once, 0 to 8. `max: 0` turns the team off. At `design`: `min` is how many must have read a spec before a run starts. At a stage with an orchestrator: it picks a number between the two, one agent per task at most for a team that writes. At a stage with none: one agent per angle, or `max` |
| `model` | An alias (`haiku`, `sonnet`, `opus`, `fable`) or a full id; `""` is the session's subagent default. `opus` by default, for the orchestrator too; `fable` for `reviewers` and a team that extends them |
| `effort` | `low`, `medium`, `high`, `xhigh` or `max`; `medium` by default, for the orchestrator too |
| `prompt` | Added to a built-in team's instructions; the instructions of a team of your own |
| `description` | One line the lead and the orchestrator read to know what the team is for |
| `permission_mode` | How its agents' permission asks are decided: `default`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions`, or `""` for the session's. A team that writes has `acceptEdits` unless set, the others the session's |
| `paths` | The globs the team owns, which no other team writes. A team with `paths` writes; one with none reads, and writes nothing |
| `test` | `command`: the team's own tests, which the `tests` stage runs after the project's `test.command` |
| `angles` | A list of `name` and `focus`, one agent per angle. With none, each agent works with the team's instructions alone |
| `tools`, `disallowed_tools` | The only tools its agents may call, and tools withheld from them |
| `skills` | Skills loaded into each of its agents before its first turn, named as `/skills` lists them (`my-plugin:tdd`, `code-review`). None by default |
| `claude_md` | `false`: its agents start without the CLAUDE.md block (yours, the project's, its rules), from their prompt alone. `true` by default |

At a stage with an orchestrator, a team of your own that writes takes part in
a task only when the task gives it files; implementers and testers take part
in every task. For example, a
documentation team on a cheaper model and a security review:

```yaml
test:
  command: npm test
teams:
  implementers: { max: 3, model: opus, effort: xhigh }
  critics: { min: 1 }            # every spec is read by a critic before it is built
  docs:
    stage: build
    description: Write the user documentation of each task.
    prompt: Write or update the page of each task under docs/, from the contract.
    min: 0
    max: 1
    model: sonnet
    effort: medium
    paths: ["docs/**"]
  security:
    stage: review
    description: Read the change for security problems.
    prompt: Look for injection, missing authorisation checks and secrets in the code.
    max: 1
```

**Stages.** A run goes through stages in order, as a CI pipeline goes
through its jobs, the mod moving it from one to the next: `design`, `build`,
`tests` and `review` unless `stages` lists others. A stage gets the spec and
the last report of each stage before it, and ends with a report and a
verdict. Who works in it is one of four kinds:

| Kind | Set by | Who works |
| --- | --- | --- |
| The lead's | `design`; first, when there | You and the lead, before the run; the lead calls in its teams. A run starts after it |
| An orchestrator | `orchestrator: true`, or a mapping of its settings (`model`, `effort`, `prompt`, `skills`) over the config's `orchestrator` (`build`) | An agent of the stage, `atelier:orchestrator-<stage>`, splits the work among the stage's teams; its report is the stage's |
| Every team at once | `orchestrator: false` or left out (`review`, and a stage of your own) | Each team that is on, one agent per angle, all on the same input; the stage's report is theirs |
| A command | `run` (`tests`) | No agent: the mod runs the command through `sh -c`, and exit 0 passes. The built-in `tests` with no `run` runs `test.command` and each team's own |

What a stage does with what it finds:

| Key | Meaning |
| --- | --- |
| `sends_back` | `{ to, rounds, then }`, or `false`. What fails (a command's output, or what its agents put under **To fix**) goes back to `to`, a stage before this one, which works again with it, and the run goes through every stage from there. `rounds` (1 to 5) is how many times in a run; once they are used, `then` says what follows: `continue` (the default: the run goes on, and what is left reaches you in its last message), `stop`, or `ask` (the lead answers retry, for one round more, continue or stop). A stage that sends nothing back and fails stops the run |
| `decisions` | `end`: what its agents put under **To decide** reaches you in the run's last message. `now`: the run waits while the lead asks you, and your answer goes on with the run. `false`: nothing is kept apart |

A stage with neither only hands its report over, as it is. The built-in ones:
`tests` sends back to `build` `max_rounds` times, then asks; `review` sends
back to `build` once, then goes on, and keeps what takes a decision for the
end. A stage whose agents sort what they find is told the headings it
declares; at a stage with an orchestrator, the orchestrator sorts its report.

After `design` the stages come in any order, and each may be left out:
`[design, review, build, tests]` has the spec read before anything is built,
`[design, review]` builds nothing and is started with the spec alone, and
`[design]` alone is a workflow whose result is the spec you settle with the
lead. Several stages may have an orchestrator: each works with the teams of
its own stage, and the tasks of the run go to the teams that write at those
stages.

```yaml
stages:
  - design
  - build
  - name: lint
    run: npm run lint
    sends_back: { to: build, rounds: 2, then: ask }
  - tests
  - name: qa
    description: Run the app and try the main paths.
    sends_back: { to: build }        # once, then the run goes on
    decisions: now
  - review
teams:
  smoke:
    stage: qa
    description: Start the app and try what the spec changes.
    prompt: Start the app with npm run dev and try each path the spec names.
    max: 1
```

A stage with no team on, and that runs no command, is passed over. A
built-in team whose stage is not in the list is not in force, and a team of
your own needs a stage that is. A list this version cannot run (an empty one,
`design` not first, a name twice, a stage that sends back to one after it) is
named by `/atelier status`, and the stages stay as they were.

### Worktrees and the stack

Inside a git repository, each run works in a git worktree of its own, on a
branch of its own, while you and the lead stay in the session's folder. A run
is one layer of the session's stack: one branch and one worktree.

- A new run makes a new layer on the layer made last, so a second run builds
  on what the first one did. The first layer starts from the session's
  branch, or its commit when no branch is checked out. The lead's `start`
  takes `on` to stack the run on another layer, or `on: base` to start it
  from the session's branch.
- To fix a layer, the lead starts a run with `layer` set to its name: the run
  works in that layer's worktree again, and no layer is made. A layer has one
  run at a time: a start in a layer whose run is under way is refused.
- Runs in different layers go at once, up to `max_runs`, each with its own
  agents, commands, questions and last message. A run stacked on a layer
  whose run is under way starts from that layer's last commit, without what
  that run is making, and the lead is told.
- A layer is named after the spec's file (`retry`, then `retry-2`), its
  branch is `atelier/<name>` and its worktree `.atelier/worktrees/<name>`. A
  session started in a subfolder of the repository has its runs work in the
  same subfolder of their worktree.
- Every agent of the run starts in the worktree, a command stage runs there,
  and the board's Changes are read there. The spec, the run's records and the
  board stay in your folder.
- A worktree outside the project's folder (a `worktree.dir` such as
  `../trees`, or where Worktrunk puts them) is no part of the session's
  workspace, so each file call there asks, and a background agent has nobody
  to answer. atelier answers the file asks of a run's agents inside their own
  run's worktree: a read, and a write where the agent's team writes and its
  `permission_mode` is `acceptEdits` or `bypassPermissions`. A shell
  command is asked about as the session's rules say, and the write guard
  still holds each team to its files.
- A worktree starts from the last commit of what it is stacked on: what is
  uncommitted in your folder, or in the layer below, is not in it. The lead is
  told when that is the case.
- When a run is done, the mod commits all of its work on the layer's branch,
  under the spec's first heading. A `.atelier/runs/` in the worktree is left
  out of that commit (`git add -A -- :/ ':(exclude).atelier/runs'`): a run's
  records are kept in your folder and belong in no layer. The rest of
  `.atelier/`, such as `atelier.yml` and the specs, is committed as any other
  file. A run that stops commits nothing, and its
  work stays in the worktree. So does the work of a commit that fails, and the
  run's last message carries what git said.
- The mod never pushes, opens a pull request or rebases. The lead does so when
  you ask: a rebase is done in the layer's worktree, by the lead or by a run in
  that layer. Nothing watches for conflicts between layers.
- `/atelier status` lists the stack: each layer's branch, folder, what it is
  stacked on, its last commit, a run under way in it, and whether its base has
  moved, which needs a rebase. The band shows the branch of the run (with
  several under way, each row its layer), and the board has the stack.

Outside a git repository, or with `worktree.enabled: false`, a run works in
the session's folder.

The `worktree` keys take commands of your own, each run through `sh -c`:

| Key | Runs | When it fails |
| --- | --- | --- |
| `create` | From the project's root, in place of `git worktree add -b <branch> <folder> <base>`. The mod then finds the worktree by its branch in `git worktree list` | The run does not start, and the lead is given the command's output |
| `setup` | In the new worktree, once, as the layer is made: to install the dependencies, say | The run does not start and no layer is added. The worktree is left there for you to look at, and the lead is told where it is and how to remove it |
| `teardown` | In the worktree, before `/atelier drop` removes it | The worktree is not removed, unless `force` |

Each is given these variables; nothing is replaced in the command itself:

| Variable | Value |
| --- | --- |
| `ATELIER_LAYER` | The layer's name |
| `ATELIER_BRANCH` | Its branch |
| `ATELIER_BASE` | What it starts from: the branch of the layer below, or the session's branch or commit |
| `ATELIER_WORKTREE` | Its worktree. For `create`, the folder the mod would have used |
| `ATELIER_RUN` | The run's id; for `teardown`, the last run of the layer |
| `ATELIER_ROOT` | The session's folder |

With Worktrunk (`wt`), which places the worktrees where its own config
says and runs its own hooks:

```yaml
worktree:
  create: wt switch --create "$ATELIER_BRANCH" --base "$ATELIER_BASE" --no-cd --yes
  setup: npm ci
```

### Detection

The mod looks four folders deep for manifests, leaving out what is fetched or
built (`node_modules`, `target`, `dist`, hidden folders), and reads off each:

| Toolchain | Recognised by | Tests |
| --- | --- | --- |
| Node | `package.json` | its `test` script through npm, pnpm, yarn or bun (by lock file); vitest, jest, mocha, ava or playwright run directly where there is no script, and a bare `vitest` script is run once rather than watched |
| Deno | `deno.json` | `deno test`, or its `test` task |
| Rust | `Cargo.toml` | `cargo test`, or `cargo nextest run` with a nextest config |
| Python | `pyproject.toml`, `setup.py`, `requirements.txt`, `Pipfile` | pytest where it is declared, else Django's or unittest's, through uv, poetry, pdm or pipenv (by lock file) |
| Go | `go.mod` | `go test ./...` |
| JVM | `pom.xml`, `build.gradle` | Maven or Gradle, by the wrapper where there is one |
| .NET | `*.sln`, `*.csproj` | `dotnet test` |
| PHP | `composer.json` | Pest or PHPUnit |
| Ruby | `Gemfile` | RSpec, or the Rails or rake tests |
| Claude Code plugins | `.claude-plugin/plugin.json`, or a marketplace of them | `claude plugin validate` and `claude plugin test` on each plugin, as one toolchain |
| Elixir, Swift, Dart, CMake | `mix.exs`, `Package.swift`, `pubspec.yaml`, `CMakeLists.txt` | `mix test`, `swift test`, `dart test` or `flutter test`, `ctest` after a build |

A manifest under another of its family (a workspace's member, a module of a
build) belongs to that one, and a `package.json` that only holds tooling is
passed over. Where nothing is recognised, a `test` target in a `Makefile` or
a `justfile` gives the test command, and the rest keeps its defaults.

- **One toolchain.** `test.command` is its command, the implementers own
  its code folders, and the testers own its test files and are told its
  framework.
- **Several toolchains.** The implementers own the code of all of them. Each
  toolchain has a tester team of its own (`testers-rust`, `testers-node`,
  ...) that extends the testers, owns that toolchain's test files and holds
  its test command, run from its folder; the built-in `testers` team is
  off. The lead gives each task the tester team of the toolchain it touches,
  and a task with none is refused.

`/atelier status` shows what was found and the commands the tests run with.
What the mod read is a starting point: a project laid out otherwise sets its
`paths` and commands in the file.

### Limits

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

## Adding a mod

Create `mods/<name>/` with `.claude-plugin/plugin.json`, `hooks/hooks.json` and
the hooks module, and run it from the clone as described under
[Working on a mod from a clone](#working-on-a-mod-from-a-clone).

```sh
claude plugin validate mods/<name>   # what the engine will accept or refuse
claude plugin test mods/<name>       # the mod's *.test.ts
```

Then give the mod its line in the index under [Mods](#mods) and a section of
its own with the same sub-headings as the others (How it works, Commands, What
it shows, Options), leaving out any that do not apply. A diagram goes in the
mod's `assets/` folder. A new mod also gets an entry in
`.claude-plugin/marketplace.json`, with its `name`, its `source`
(`./mods/<name>`) and the `description` of its `plugin.json`, so it can be
installed from the marketplace.

Once pushed, the mod installs by its name like the others. A change to a mod
already published reaches its installed copies through `claude plugin update`:
raise `version` in its `plugin.json` with the change.

`.claude-plugin/types/` inside a mod is written by Claude Code and ignored by
git.
