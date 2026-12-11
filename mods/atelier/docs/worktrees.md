# Worktrees and the stack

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
- What a run's tests or tools leave behind is kept out of that commit by git
  itself, whatever the project's `.gitignore` says: `__pycache__/`,
  `*.py[cod]`, `.pytest_cache/`, `.mypy_cache/`, `.ruff_cache/`, `.tox/`,
  `.venv/`, `node_modules/`, `.DS_Store`, `Thumbs.db`, `*.swp`, `*~`,
  `*.orig` and `*.rej`, then the patterns of `worktree.ignore`. Build outputs
  such as `dist/` are not on the list, as some projects commit them. The mod
  keeps them in a block of the repository's `.git/info/exclude`, between two
  lines that name atelier, which every worktree of the repository reads; it
  writes the block when a layer is made or worked in again, before the commit
  and before a drop, rewrites it when the list changes, and leaves your own
  lines there as they are. No file is added to the project, and the board's
  Changes and the check before `/atelier drop` leave these files out too. A
  file the project already tracks stays tracked: ignore rules do not untrack
  files. Nothing is written outside git or with `worktree.enabled: false`.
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
