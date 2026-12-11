# Configuring atelier

Everything here is optional. With no config file, atelier reads the project's toolchains and sets itself up (see [Detection](#detection)).

## The config file

A project needs no setup: with no config file, `/atelier on` reads the
project's toolchains off its manifests and sets the tests, the paths and the
tester teams from them (see [Detection](#detection)). `/atelier init` writes
that same config to `.atelier/atelier.yml`, with every key and what it means,
for you to change; from then on the file is what counts. The mod has no row
in `/config`. The file is meant to be committed. Everything else under
`.atelier/` (specs, runs, worktrees) is kept out of git by a
`.atelier/.gitignore` the mod writes: `*`, `!.gitignore`, `!*.yml`, so only the
`.gitignore` and the yml files are left in. An older file gets those three
lines appended; a file that already has a `*` line is yours and is left alone.
To version the specs, add `!specs/` and `!specs/**` after the mod's lines.
What git already tracks stays tracked. A key left out keeps its default, and a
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
| `worktree.enabled` | `true` | Inside a git repository, each run works in a worktree of its own (see [Worktrees and the stack](worktrees.md)). `false`: in the session's folder |
| `worktree.dir` | `.atelier/worktrees` | Where the mod makes the worktrees, from the project's root, one folder per layer |
| `worktree.branch` | `atelier/{name}` | A layer's branch; `{name}`, the layer's name, must be in it |
| `worktree.create` | empty | A command that makes the worktree in place of `git worktree add` |
| `worktree.setup` | empty | A command run once in a new worktree |
| `worktree.teardown` | empty | A command run in a worktree before `/atelier drop` removes it |
| `worktree.timeout_seconds` | `600` | How long each of those commands, and `git worktree add`, may run; ten minutes at most |
| `worktree.ignore` | empty | Gitignore patterns kept out of the layers' commits, beside the mod's own list (see [Worktrees and the stack](worktrees.md)). A comment or a pattern over two lines is named and left out |
| `stages` | `design`, `build`, `tests`, `review` | The stages a run goes through, in order; see **Stages** below |
| `teams.<name>` | | One team; see below |

## Global configs

A config can also live outside any project, in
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

## Teams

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

## Stages

A run goes through stages in order, as a CI pipeline goes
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

## The workflow editor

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

## Detection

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
