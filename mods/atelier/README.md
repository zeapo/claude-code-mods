# atelier

atelier makes a Claude Code session work like a small team. You talk to one agent, the design lead. When the two of you agree on a spec, a run builds it in the background: some agents write the code, others write the tests from the same spec, the tests run, and reviewers read the result. At the end the lead tells you what was built and what is left for you to decide.

![The three rooms of atelier: design, build and review](assets/atelier.svg)

## Install

Type this at the prompt of a Claude Code session, then start a new session:

```
/plugin install atelier --marketplace zeapo/claude-code-mods
```

To update it later, run `claude plugin update atelier` and start a new session.

## Try it

1. Run `/atelier on`. The session's main agent becomes the design lead.
2. Say what you want built. The lead asks questions and writes a spec to `.atelier/specs/`. The spec ends with a list of tasks, each with the names, signatures and behaviour the code must have.
3. When the spec looks right, tell the lead to start. Claude Code asks you to allow the run.
4. Carry on talking to the lead, or watch the run: two rows above the prompt show where it stands, and `/atelier board` opens a page with every task and agent.
5. Read the message that ends the run. In a git repository the work is committed on a branch of its own, `atelier/<name>`, in a worktree of its own. Nothing is pushed, and the code in your folder is left as it is.

A project needs no setup. atelier finds the test command from the project's manifests (`package.json`, `Cargo.toml`, `pyproject.toml` and others). `/atelier off` gives you an ordinary session back.

## What a run does

A run goes through three stages after the design. You can change them, see [Configuration](#configuration).

- Build: implementers write the code and testers write the tests, at the same time, from the same spec. The two teams cannot message each other, and neither can write the other's files. Hooks enforce this for the file tools; a shell command is not checked.
- Tests: atelier runs your test command. When it fails, the output goes back to the build, up to three times. After that the lead asks you whether to retry, continue or stop.
- Review: reviewers read the result and sort what they find. What the spec already settles goes back to the build once. What needs a decision is kept for you.

If the spec leaves something open, the question comes up to the lead, which answers from the spec or asks you.

Several runs can go at once, three by default. Each new run is stacked on the branch of the one before, so a second run builds on the first. See [Worktrees and the stack](docs/worktrees.md).

A run uses many agents, so it costs much more than doing the same change in one session. It is worth it for a change with a clear contract and real tests, and too much for a small fix.

## Above the prompt

```
 ATELIER  design lead · #123 Retry policy for the HTTP client · ⎇ atelier/retry
✓ design ─ ● build ─ ○ tests ─ ○ review ─ ○ done   ▰▰▰▱▱▱▱▱▱▱ 2/7 green · 3 agents at work · 1 question for you
```

The first row is the subject and the run's branch. The second is the stage the run is at, how many tasks pass their tests, and whether a question is waiting for you.

## Commands

| Command | What it does |
| --- | --- |
| `/atelier on`, `/atelier off` | Turns the design lead on or off for this session. A run under way goes on after `off` |
| `/atelier status` | Where each run stands, the teams, the branches and the config in use |
| `/atelier board` | Opens the board in the browser |
| `/atelier focus [#ref] [title]` | Sets the subject shown above the prompt |
| `/atelier init` | Writes `.atelier/atelier.yml` from what was found in the project |
| `/atelier edit` | Opens the workflow editor in the browser |
| `/atelier use [name]`, `/atelier save [name]` | Chooses or saves a config of your own, kept outside the project |
| `/atelier reload` | Reads the config again |
| `/atelier stop [run\|layer\|all]` | Stops a run |
| `/atelier drop <layer> [force]` | Removes the worktree of a finished run and keeps its branch |

[Every command in detail](docs/commands.md).

## Configuration

`/atelier init` writes `.atelier/atelier.yml` with every key and a comment on each. The ones people change first:

```yaml
test:
  command: npm test
max_rounds: 3                    # times the tests may send the work back to the build
teams:
  implementers: { max: 3, model: opus, effort: high }
  critics: { min: 1 }            # a critic reads every spec before it is built
```

By default the agents run on opus at medium effort, and the reviewers on fable. You can add teams and stages of your own, such as a lint command between build and tests or a documentation team, and keep your models and efforts in a config that applies to every project. `/atelier edit` shows the config as a graph and lets you change it in the browser (it needs Node 22.18 or later).

[Configuration in full](docs/configuration.md).

## More

- [How atelier works](docs/how-it-works.md), step by step, with the board and the known limits
- [Configuration](docs/configuration.md)
- [Worktrees and the stack](docs/worktrees.md)
- [Commands](docs/commands.md)
