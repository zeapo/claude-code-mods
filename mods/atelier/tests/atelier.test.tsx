import { expect, mock, test as kitTest } from 'claude-code/testing'
import type { Engine, Plugin, TestBody } from 'claude-code/testing'

import type { On } from 'claude-code'

import { columnOf, renderBoard } from '../hooks/board'
import { DEFAULT_CONFIG, GLOBAL_TEMPLATE, JUNK, portable, TEMPLATE, agentName, parseConfig, runStagesOf, teamsAt, template } from '../hooks/config'
import { detect } from '../hooks/detect'
import { parseDiff } from '../hooks/diff'
import { globToRegExp, ownerOf, relativeTo } from '../hooks/globs'
import { leadBrief, orchestratorPrompt, partsOf, promptsAround, sortReport, teamPrompt } from '../hooks/prompts'
import type { Run, Task } from '../types'

const TASK: Task = {
  id: 'T1',
  title: 'Retry <policy>',
  contract: 'retry(fn, times) in src/retry.ts',
  paths: { implementers: ['src/retry.ts'], testers: ['tests/retry.test.ts'] },
  sides: { implementers: 'pending', testers: 'pending' },
  verdict: 'untested',
  rounds: 0,
  note: '',
}

// One implementer and one tester at most, a team of the project's own at each
// stage, and one round of feedback.
const YAML = [
  'test:',
  '  command: npm test',
  'max_rounds: 1',
  'orchestrator: { model: opus, effort: xhigh }',
  'teams:',
  '  critics: { min: 1, max: 2 }',
  '  implementers: { max: 1, paths: ["src/**"] }',
  '  testers: { max: 1, paths: ["tests/**", "**/*.test.*"] }',
  '  reviewers:',
  '    min: 0',
  '    angles: [{ name: spec, focus: Does it follow the spec? }]',
  '  docs:',
  '    stage: build',
  '    description: Write the user documentation of each task.',
  '    prompt: Write the page of each task under docs/.',
  '    min: 0',
  '    max: 2',
  '    model: sonnet',
  '    effort: medium',
  '    paths: ["docs/**"]',
  '  security:',
  '    stage: review',
  '    description: Read the change for security problems.',
  '    prompt: Look for injection and missing checks.',
  '    min: 1',
  '    max: 1',
].join('\n')

// What git diff prints for a file added and a file deleted.
const DIFF = [
  'diff --git a/src/retry.ts b/src/retry.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/retry.ts',
  '@@ -0,0 +1,2 @@',
  '+export const retry = () => 1',
  '+// <done>',
  'diff --git a/tests/old.test.ts b/tests/old.test.ts',
  'deleted file mode 100644',
  '--- a/tests/old.test.ts',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-gone',
].join('\n')

type Spawn = { agentId: string; type: string; description: string; prompt: string; cwd: string }

/**
 * A git repository as the stack needs it: the session's branch, the branches
 * and their commits, the worktrees, and what each folder has uncommitted
 * (the session's folder under ''), as git status --porcelain prints it.
 */
type Repo = {
  head: string
  branches: Map<string, string>
  worktrees: { path: string; branch: string }[]
  dirty: Map<string, string>
  behind: Map<string, number>
  commitExit: number
  // What git add staged in each folder, from the folder: the next commit there takes it.
  staged: Map<string, string[]>
  commits: { folder: string; message: string[]; files: string[] }[]
  /** The session's folder within the repository, as git rev-parse --show-prefix prints it. */
  prefix: string
  /** How git spells a folder it lists, where links lead elsewhere: [from, to]. */
  spelled: [string, string]
}

/** The commit a count names: 0000001ccc... for the first one made. */
const sha = (count: number): string => count.toString(16).padStart(7, '0').padEnd(40, 'c')

/**
 * What the repository answers to one git command, run in folder ('' the
 * session's); held: the files there are, by their whole path.
 */
const gitOf = (repo: Repo, args: readonly string[], folder: string, held: readonly string[] = []): { exitCode: number; text: string } => {
  const said = (exitCode: number, text = '') => ({ exitCode, text })
  const branchIn = (at: string): string => (at === '' || at === '/proj' ? repo.head : repo.worktrees.find(tree => tree.path === at)?.branch ?? '')
  const [verb = '', ...rest] = args

  if (verb === 'rev-parse' && rest[0] === '--is-inside-work-tree') {
    return said(0, 'true\n')
  }

  if (verb === 'rev-parse' && rest[0] === '--show-prefix') {
    return said(0, repo.prefix + '\n')
  }

  // The repository's own files, whichever worktree asks: its info/exclude is shared.
  if (verb === 'rev-parse' && rest.includes('--git-path')) {
    return said(0, '/proj/.git/' + String(rest.at(-1)) + '\n')
  }

  if (verb === 'symbolic-ref') {
    return repo.head === '' ? said(1) : said(0, repo.head + '\n')
  }

  if (verb === 'rev-parse' && rest[0] === '--verify') {
    const ref = String(rest.at(-1)).replace('^{commit}', '')
    const found =
      ref === 'HEAD'
        ? repo.branches.get(branchIn(folder)) ?? (repo.head === '' ? sha(0) : undefined)
        : ref.startsWith('refs/heads/')
          ? repo.branches.get(ref.slice('refs/heads/'.length))
          : repo.branches.get(ref) ?? (/^[0-9a-f]{40}$/.test(ref) ? ref : undefined)

    return found === undefined ? said(1) : said(0, found + '\n')
  }

  if (verb === 'worktree' && rest[0] === 'add') {
    const [, , branch = '', path = '', base = ''] = rest

    if (repo.branches.has(branch)) {
      return said(128, "fatal: a branch named '" + branch + "' already exists")
    }

    repo.branches.set(branch, repo.branches.get(base) ?? base)
    repo.worktrees.push({ path: path.replace(...repo.spelled), branch })

    return said(0, "Preparing worktree (new branch '" + branch + "')")
  }

  if (verb === 'worktree' && rest[0] === 'list') {
    return said(
      0,
      [{ path: '/proj', branch: repo.head }, ...repo.worktrees]
        .map(tree => 'worktree ' + tree.path + '\nHEAD ' + (repo.branches.get(tree.branch) ?? sha(0)) + '\n' + (tree.branch === '' ? 'detached' : 'branch refs/heads/' + tree.branch) + '\n')
        .join('\n'),
    )
  }

  if (verb === 'worktree' && rest[0] === 'remove') {
    const path = String(rest.at(-1))

    if (!repo.worktrees.some(tree => tree.path === path)) {
      return said(128, "fatal: '" + path + "' is not a working tree")
    }

    repo.worktrees = repo.worktrees.filter(tree => tree.path !== path)

    return said(0)
  }

  if (verb === 'status') {
    return said(0, repo.dirty.get(folder) ?? '')
  }

  if (verb === 'diff' && rest.includes('--cached')) {
    return said((repo.dirty.get(folder) ?? '') === '' ? 0 : 1)
  }

  // add -A stages every file under the folder, but those a pathspec after -- excludes (":(exclude)<path>", from the folder).
  if (verb === 'add') {
    const at = folder === '' ? '/proj' : folder
    const specs = rest.includes('--') ? rest.slice(rest.indexOf('--') + 1) : []
    const cut = specs.filter(spec => spec.startsWith(':(exclude)')).map(spec => spec.slice(':(exclude)'.length))

    repo.staged.set(
      folder,
      held
        .filter(path => path.startsWith(at + '/'))
        .map(path => path.slice(at.length + 1))
        .filter(path => !cut.some(out => path === out || path.startsWith(out + '/'))),
    )

    return said(0)
  }

  if (verb === 'commit') {
    if (repo.commitExit !== 0) {
      return said(repo.commitExit, 'Author identity unknown\n\n*** Please tell me who you are.')
    }

    repo.commits.push({ folder, message: rest.filter((_, index) => rest[index - 1] === '-m'), files: [...(repo.staged.get(folder) ?? [])].sort() })
    repo.staged.delete(folder)
    repo.branches.set(branchIn(folder), sha(repo.commits.length))
    repo.dirty.delete(folder)

    return said(0, '[' + branchIn(folder) + ' ' + sha(repo.commits.length).slice(0, 7) + '] ' + rest[1])
  }

  if (verb === 'rev-list') {
    return said(0, (repo.behind.get(String(rest.at(-1))) ?? 0) + '\n')
  }

  return said(0)
}

// The plugin's folder, where the tests run: the kit hands the engine beneath
// a hook's relative path resolved against it, whatever loop raised the hook.
const HERE = ((import.meta as { dir?: string; dirname?: string }).dirname ?? (import.meta as { dir?: string }).dir ?? '').replace(/\/tests\/?$/, '')

/**
 * A plugin above the mod that tells the world beneath, through its store,
 * whose events the mod's hooks are handling: an agent's report, its tool
 * calls, its messages and its permission asks. The engine raises those in the
 * agent's loop, where a relative path, a process with no folder and
 * $.session.cwd() are the agent's folder, its worktree, and not the session's:
 * the world does the same, so a record the mod writes there shows. What the
 * mod's timers do while such an event is in flight counts as the agent's too:
 * stricter than the engine, which gives a timer the session's folder.
 */
const LOOPS: Plugin = {
  name: 'loops',
  tier: 'prepend',
  register(on) {
    const within = async <T,>(set: (key: string, value: string) => Promise<unknown>, agentId: string | undefined, go: () => Promise<T>): Promise<T> => {
      if (agentId === undefined || agentId === '') {
        return go()
      }

      await set('in', agentId)

      try {
        return await go()
      } finally {
        await set('out', agentId)
      }
    }

    on('agent.report', ($, e, next) => within((key, value) => $.store.set(key, value), e.agentId, () => next(e)))
    on('tool.call', ($, e, next) => within((key, value) => $.store.set(key, value), e.agentId, () => next(e)))
    on('session.send', ($, e, next) => within((key, value) => $.store.set(key, value), e.agentId, () => next(e)))
    on('classic.PermissionRequest', ($, e, next) => within((key, value) => $.store.set(key, value), e.agent_id, () => next(e)))
  },
}

/** Every test loads LOOPS beside the mod. */
const test = (name: string, body: TestBody): void => kitTest(name, { plugins: [LOOPS] }, body)

/** The engine beneath the mod: a file system in memory, agents that start, a shell that passes. */
const world = (on: On, files: Record<string, string> = {}) => {
  const state = {
    clock: mock.clock(on),
    files: new Map(Object.entries(files)),
    registered: [] as Record<string, unknown>[],
    // The tools the mod registered, each as it described it to the model.
    tools: [] as Record<string, unknown>[],
    spawned: [] as Spawn[],
    prompts: [] as string[],
    messages: [] as { to: unknown; text: string }[],
    isDeliverable: true,
    commands: [] as string[],
    exitCode: 0,
    tree: '',
    diff: '',
    waits: [] as string[],
    stored: new Map<string, unknown>(),
    // The folder each command ran in, beside commands: '' for the session's.
    cwds: [] as string[],
    // The folders the snapshots of the board's Changes were taken in.
    snapshots: [] as string[],
    // Every git command, "folder: args" when it ran in another folder than the session's.
    gits: [] as string[],
    // The person's worktree hooks, with their folder and variables, and the exit code each gives.
    hooks: [] as { command: string; cwd: string; env: Record<string, string> }[],
    hookExits: new Map<string, number>(),
    repo: null as Repo | null,
    // The agents whose events the mod is handling, the latest last (see LOOPS).
    loops: [] as string[],
    // Every write the mod asked for, landed or not, by the file's name in the project.
    // gits: how many git commands had been asked for before it.
    writes: [] as { path: string; text: string; ifVersion: number | undefined; gits: number }[],
    // The files no write reaches: a write there fails.
    locked: new Set<string>(),
    // The files someone else writes right after the mod looked for them and found none: name and text.
    late: new Map<string, string>(),
  }

  // The folder of the loop the mod's hook runs in: the agent's own when it was started in one, else the session's.
  const loopFolder = (): string => {
    const agentId = state.loops.at(-1)
    const cwd = agentId === undefined ? '' : state.spawned.find(agent => agent.agentId === agentId)?.cwd ?? ''

    return cwd === '' ? '/proj' : cwd
  }
  // A path by its name in the project, the session's folder being /proj: a relative one is the loop's folder's, and
  // one outside the project keeps its whole path, a worktree's under ../trees as much as the person's configs. A file
  // of the mod's own, which a test puts under the plugin's folder by its whole path, is read there.
  const inProject = (path: string): string => {
    const isRelative = HERE !== '' && (path === HERE || path.startsWith(HERE + '/')) && !state.files.has(path)
    const full = isRelative ? loopFolder() + path.slice(HERE.length) : path

    return full === '/proj' ? '' : full.startsWith('/proj/') ? full.slice('/proj/'.length) : full
  }

  on('fs.list', (_, e) => {
    const folder = inProject(e.path.replace(/\/+$/, ''))
    const prefix = folder === '' ? '' : folder + '/'
    const names = new Map<string, 'file' | 'dir'>()

    for (const name of state.files.keys()) {
      // A file outside the project, named by its whole path, is in no folder of the project.
      if (name.startsWith(prefix) && (prefix !== '' || !name.startsWith('/'))) {
        const [first = '', ...rest] = name.slice(prefix.length).split('/')

        names.set(first, rest.length > 0 ? 'dir' : 'file')
      }
    }

    return { value: [...names].map(([name, kind]) => ({ name, kind, size: 0, mtimeMs: 0, isLink: false })) }
  })
  on('command.register', () => ({ value: { command: 'atelier' } }))
  on('agent.register', (_, e) => {
    state.registered.push(e as unknown as Record<string, unknown>)

    return { value: { agent: 'atelier:' + e.name } }
  })
  on('tool.register', (_, e) => {
    state.tools.push(e as unknown as Record<string, unknown>)

    return { value: { tool: 'mcp__atelier__' + e.name } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: loopFolder() }))
  // The person's home, where their own configs are, and the mod's store, which sessions share.
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('store.get', (_, e) => ({ value: state.stored.get(e.key) }))
  on('store.set', (_, e, next) => {
    // LOOPS saying whose events the mod handles: none of the store's.
    if (next.origin.plugin === LOOPS.name) {
      const at = state.loops.lastIndexOf(String(e.value))

      if (e.key === 'in') {
        state.loops.push(String(e.value))
      } else if (at >= 0) {
        state.loops.splice(at, 1)
      }

      return { value: undefined }
    }

    state.stored.set(e.key, e.value)

    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    state.stored.delete(e.key)

    return { value: undefined }
  })
  on('fs.read', (_, e) => {
    const path = inProject(e.path)
    const found = state.files.get(path)

    if (found === undefined) {
      const late = state.late.get(path)

      // Not there when read, and there a moment later.
      if (late !== undefined) {
        state.files.set(path, late)
        state.late.delete(path)
      }

      throw new Error('read failed: ENOENT')
    }

    return { value: found }
  })
  on('fs.write', (_, e) => {
    const path = inProject(e.path)
    const isThere = state.files.has(path)

    state.writes.push({ path, text: e.text, ifVersion: e.ifVersion, gits: state.gits.length })

    if (state.locked.has(path)) {
      throw new Error('write failed: EACCES')
    }

    if (e.ifVersion === 0 && isThere) {
      return { value: { isSet: false, version: 1 } }
    }

    state.files.set(path, e.text)

    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: 1 } }
  })
  on('fs.rename', (_, e) => {
    state.files.set(inProject(e.to), state.files.get(inProject(e.from)) ?? '')
    state.files.delete(inProject(e.from))

    return { value: undefined }
  })
  on('fs.stat', () => {
    throw new Error('stat failed: ENOENT')
  })
  // A mod's own spawn reaches the bottom as the Agent tool's call, and the id
  // answered here does not come back to it: the mod then reads it off the list.
  on('agent.spawn', (_, e) => {
    const call = e as unknown as { subagent_type?: string; subagentType?: string; description: string; prompt: string }

    const agentId = 'a' + (state.spawned.length + 1)

    state.spawned.push({
      agentId,
      type: call.subagent_type ?? call.subagentType ?? '',
      description: call.description,
      prompt: call.prompt,
      cwd: (e as unknown as { cwd?: string }).cwd ?? '',
    })

    return { model: 'opus', agentId }
  })
  on('agent.list', () => ({
    value: state.spawned.map(agent => ({ id: agent.agentId, description: agent.description, type: agent.type, status: 'running', kind: 'local_agent' })),
  }) as never)
  on('agent.report', (_, e) => ({ text: e.text }))
  on('prompt.submit', (_, e) => {
    state.prompts.push(e.text)

    return { text: e.text, context: e.context }
  })
  on('session.send', (_, e) => {
    if (!state.isDeliverable) {
      return { isDelivered: false as const, reason: 'the agent is gone' }
    }

    state.messages.push({ to: e.to, text: e.text })

    return { isDelivered: true as const }
  })
  on('process.run', (_, e) => {
    const done = (exitCode: number, stdout: string) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    // With no folder named, the loop's: the session's ('') but in an agent's hook.
    const at = e.init?.cwd ?? loopFolder()
    const cwd = at === '/proj' ? '' : at

    // What a tool waits beside while its agents work: over at once here, where no time passes.
    if (e.argv[0] === 'sleep') {
      state.waits.push(e.argv.join(' '))

      return done(0, '')
    }

    // What names the repository, whichever worktree this is.
    if (e.argv[0] === 'git' && e.argv.includes('--git-common-dir')) {
      return done(0, '/proj/.git\n')
    }

    // Any other git: a repository answers when the test sets one up, and none otherwise.
    if (e.argv[0] === 'git') {
      state.gits.push((cwd === '' ? '' : cwd + ': ') + e.argv.slice(1).join(' '))

      const held = [...state.files.keys()].map(name => (name.startsWith('/') ? name : '/proj/' + name))
      const answer = state.repo === null ? { exitCode: 128, text: 'fatal: not a git repository' } : gitOf(state.repo, e.argv.slice(1), cwd, held)

      return done(answer.exitCode, answer.text)
    }

    // The snapshot of the working tree: no repository unless the test names a tree.
    if (String(e.argv[2]).includes('git write-tree')) {
      state.snapshots.push(cwd)

      if (state.tree !== '' && e.argv[5] !== '') {
        state.files.set(inProject(String(e.argv[6])), state.diff)
      }

      return done(state.tree === '' ? 3 : 0, state.tree)
    }

    // A worktree hook of the person's: it is given the ATELIER_* variables. Worktrunk makes its worktrees under /wt.
    const env = e.init?.env ?? {}

    if (e.argv[0] === 'sh' && env.ATELIER_LAYER !== undefined) {
      const command = String(e.argv[2])
      const exitCode = state.hookExits.get(command) ?? 0

      state.hooks.push({ command, cwd: at, env })

      if (exitCode === 0 && command.startsWith('wt switch') && state.repo !== null) {
        state.repo.branches.set(env.ATELIER_BRANCH ?? '', state.repo.branches.get(env.ATELIER_BASE ?? '') ?? env.ATELIER_BASE ?? '')
        state.repo.worktrees.push({ path: '/wt/' + env.ATELIER_LAYER, branch: env.ATELIER_BRANCH ?? '' })
      }

      return done(exitCode, exitCode === 0 ? 'hook output' : 'hook failed here')
    }

    state.commands.push(e.argv.join(' '))
    state.cwds.push(cwd)

    return done(state.exitCode, 'suite output')
  })
  on('tool.call', () => ({ result: {} }))

  return {
    ...state,
    // The mod starts its agents from a timer: let it fire.
    tick: () => state.clock.advance(300),
    agent: (label: string) => state.spawned.find(agent => agent.description.includes(label)),
    setExit: (code: number) => {
      state.exitCode = code
    },
    /** Whether a message wakes an agent: one that is gone is not woken. */
    setDeliverable: (isDeliverable: boolean) => {
      state.isDeliverable = isDeliverable
    },
    /** Lets the session's timer fire until the run has made every move it can. */
    settle: async (ticks = 6) => {
      for (let count = 0; count < ticks; count += 1) {
        await state.clock.advance(300)
      }
    },
    /** The agents of a type, in the order they started. */
    agents: (type: string) => state.spawned.filter(agent => agent.type === type),
    /** The project is a git repository whose working tree differs so from the run's start. */
    setDiff: (tree: string, diff: string) => {
      state.tree = tree
      state.diff = diff
    },
    /** The project is a git repository, on main unless told otherwise (an empty head: detached), for the stack to work in. */
    setRepo: (head = 'main'): Repo => {
      state.repo = { head, branches: new Map(head === '' ? [] : [[head, sha(0)]]), worktrees: [], dirty: new Map(), behind: new Map(), commitExit: 0, staged: new Map(), commits: [], prefix: '', spelled: ['', ''] }

      return state.repo
    },
    /** What a hook of the person's exits with. */
    setHookExit: (command: string, exitCode: number) => {
      state.hookExits.set(command, exitCode)
    },
  }
}

const command = (args: string) => ({ command: 'atelier', args }) as never

const typed = (text: string) => ({ text, origin: { kind: 'composer' }, wait: false }) as never

const report = (agentId: string, subagentType: string, text: string, status = 'completed') =>
  ({ agentId, subagentType, provider: { plugin: 'atelier', tier: 'user' }, status, text }) as never

const call = (tool: string, input: Record<string, unknown> = {}, agentId?: string) =>
  ({ tool: tool.includes('__') || /^[A-Z]/.test(tool) ? tool : 'mcp__atelier__' + tool, ...input, ...(agentId === undefined ? {} : { agentId }) }) as never

const START = {
  tool: 'mcp__atelier__start',
  spec_path: '.atelier/specs/retry.md',
  tasks: [
    { id: 'T1', title: 'Retry policy', contract: 'retry(fn, times)', paths: { implementers: ['src/retry.ts'], testers: ['tests/retry.test.ts'], docs: ['docs/retry.md'] } },
    { id: 'T2', title: 'Backoff', contract: 'backoff(n)', paths: { implementers: ['src/backoff.ts'], testers: ['tests/backoff.test.ts'] } },
  ],
} as never

const BAND = {
  plugin: 'atelier',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const


/** Two tasks for the built-in teams alone. */
const TASKS = [
  { id: 'T1', title: 'Retry policy', contract: 'retry(fn, times)', paths: { implementers: ['src/retry.ts'], testers: ['tests/retry.test.ts'] } },
  { id: 'T2', title: 'Backoff', contract: 'backoff(n)', paths: { implementers: ['src/backoff.ts'], testers: ['tests/backoff.test.ts'] } },
]

/** A start call of the lead's on the spec, with tasks or without, and where in the stack when said. */
const starting = (tasks?: unknown[], where: { on?: string; layer?: string } = {}) =>
  ({ tool: 'mcp__atelier__start', spec_path: '.atelier/specs/retry.md', ...(tasks === undefined ? {} : { tasks }), ...where }) as never

const SESSION = { cwd: '/proj', surface: 'terminal', isInteractive: true } as const

/** The run as the mod last wrote it beside the board. */
const runOf = (engine: { files: Map<string, string> }): Run =>
  JSON.parse([...engine.files].findLast(([name]) => name.startsWith('.atelier/runs/') && name.endsWith('/state.json'))?.[1] ?? 'null') as Run

/**
 * What an earlier version left in the session's state: the run, read as it
 * was stored until the mod writes one of its own over it.
 */
const stored = (on: On, run: unknown) => {
  let isWritten = false

  // At version 0, unset beneath: the mod's first write over it lands.
  on('state.get', (_, e, next) => (isWritten || e.key !== 'run' ? next(e) : { value: { value: run, version: 0 } }) as never)
  on('state.set', (_, e, next) => {
    isWritten ||= e.key === 'run'

    return next(e)
  })
}

/** An agent's description without the run's id: "atelier reviewers:spec, round 2". */
const named = (agent: { description: string }): string => agent.description.replace(/ \([^()]*\)$/, '')

// The file that keeps .atelier/ out of git, and what atelier writes there: everything is ignored but the file itself
// and the yml files at the top of .atelier/.
const IGNORE = '.atelier/.gitignore'
const KEPT_OUT = '*\n!.gitignore\n!*.yml\n'


test('globs name the team a path belongs to', () => {
  const zones = [
    { team: 'implementers', globs: ['src/**'] },
    { team: 'testers', globs: ['tests', '**/*.test.*'] },
  ]

  expect(globToRegExp('src/**').test('src/a/b.ts')).toBe(true)
  expect(globToRegExp('src/*.ts').test('src/a/b.ts')).toBe(false)
  expect(globToRegExp('**/*.{test,spec}.ts').test('pkg/a.spec.ts')).toBe(true)
  expect(ownerOf('src/retry.ts', zones)).toBe('implementers')
  // A path two teams claim goes to the one declared last: a test beside the code is a test.
  expect(ownerOf('src/retry.test.ts', zones)).toBe('testers')
  expect(ownerOf('tests/unit/retry.py', zones)).toBe('testers')
  expect(ownerOf('package.json', zones)).toBe(null)
  expect(relativeTo('/proj', '/proj/src/../tests/a.ts')).toBe('tests/a.ts')
  expect(relativeTo('/proj', '/etc/passwd')).toBe(null)
})

test('the project YAML sets each team and adds teams of its own', () => {
  const { config, problems } = parseConfig(YAML)
  const team = (name: string) => config.teams.find(item => item.name === name)

  expect(problems).toEqual([])
  expect(config.test.command).toBe('npm test')
  expect(config.maxRounds).toBe(1)
  expect(config.orchestrator).toEqual({ model: 'opus', effort: 'xhigh', prompt: '', permissionMode: '', skills: [] })
  expect([team('critics')?.min, team('critics')?.max]).toEqual([1, 2])
  // A key left out keeps its default.
  expect([team('implementers')?.min, team('implementers')?.max]).toEqual([1, 1])
  expect(team('reviewers')?.angles.map(angle => angle.name)).toEqual(['spec'])
  expect(team('docs')).toEqual({
    name: 'docs', stage: 'build', isBuiltin: false, description: 'Write the user documentation of each task.',
    prompt: 'Write the page of each task under docs/.', model: 'sonnet', effort: 'medium', permissionMode: 'acceptEdits',
    min: 0, max: 2, paths: ['docs/**'], angles: [], tools: [], disallowedTools: [], skills: [], claudeMd: true, base: '', test: { command: '' },
  })
  expect(teamsAt(config, 'build').map(item => item.name)).toEqual(['implementers', 'testers', 'docs'])
  expect(teamsAt(config, 'review').map(agentName)).toEqual(['reviewer', 'security'])
  // A build team's edits are accepted unless the project says otherwise; the others ask as the session does.
  expect(['implementers', 'testers', 'critics', 'security'].map(name => team(name)?.permissionMode)).toEqual(['acceptEdits', 'acceptEdits', '', ''])
  expect(parseConfig('teams: { implementers: { permission_mode: default }, testers: { permission_mode: "" } }').config.teams.map(item => item.permissionMode)).toEqual(['', 'default', '', ''])
})

test('the YAML names what it cannot read and keeps the defaults there', () => {
  const { config, problems } = parseConfig([
    'max_round: 2',
    'teams:',
    '  testers: { min: 3, max: 2, stage: review }',
    '  implementers: { effort: extreme, max: 0 }',
    '  qa: { stage: build }',
    '  Bad Name: { stage: build, prompt: x }',
  ].join('\n'))

  expect(problems).toEqual([
    'max_round is not a key atelier knows',
    'teams.implementers.effort must be one of low, medium, high, xhigh, max',
    'teams.testers.stage is build and cannot be changed',
    'teams.testers.min is over its max',
    'teams.qa is a team of your own: it needs a stage (design, build, review) and a prompt, its instructions, or extends: one of critics, implementers, testers, reviewers',
    "teams.Bad Name: a team's name is lower-case letters, digits, - and _, and none of lead, orchestrator, critic, implementer, tester, reviewer",
  ])
  // A max of 0 turns a team off.
  expect(teamsAt(config, 'build').map(team => team.name)).toEqual(['testers'])
  expect(parseConfig('teams: [').problems.length).toBe(1)
})

test('every agent runs at medium effort, on opus but the reviewers, on fable', () => {
  const settings = (source: string) => Object.fromEntries(parseConfig(source).config.teams.map(team => [team.name, team.model + ' ' + team.effort]))

  expect(settings('')).toEqual({ critics: 'opus medium', implementers: 'opus medium', testers: 'opus medium', reviewers: 'fable medium' })
  expect([DEFAULT_CONFIG.orchestrator.model, DEFAULT_CONFIG.orchestrator.effort]).toEqual(['opus', 'medium'])
  // A team takes the model and the effort of the built-in one it extends, unless it names its own.
  expect(
    settings('teams: { qa: { extends: testers }, audit: { extends: reviewers }, fast: { extends: reviewers, model: sonnet, effort: low }, docs: { stage: build, prompt: Write the docs. } }'),
  ).toEqual({
    critics: 'opus medium',
    implementers: 'opus medium',
    testers: 'opus medium',
    reviewers: 'fable medium',
    qa: 'opus medium',
    audit: 'fable medium',
    fast: 'sonnet low',
    docs: 'opus medium',
  })
  // An empty model is still the session's subagent default.
  expect(settings('orchestrator: { model: "" }\nteams: { reviewers: { model: "" } }').reviewers).toBe(' medium')
  expect(parseConfig('orchestrator: { model: "" }').config.orchestrator.model).toBe('')
  // The file init writes spells them out.
  const written = (key: string) => TEMPLATE.split('\n').filter(line => line.startsWith('    ' + key + ': ')).map(line => line.trim())

  expect(written('effort')).toEqual(['effort: medium', 'effort: medium', 'effort: medium', 'effort: medium'])
  expect(written('model')).toEqual(['model: "opus"', 'model: "opus"', 'model: "opus"', 'model: "fable"'])
  expect(TEMPLATE.includes('orchestrator:\n  model: "opus" ')).toBe(true)
})

test('a config of the person\'s own is laid over what the project told, each toolchain\'s testers included', () => {
  const found = detect(['web/', 'web/package.json', 'web/src/', 'backend/', 'backend/Cargo.toml', 'backend/src/', 'backend/src/lib.rs'], {
    'web/package.json': JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '^29' } }),
  })
  const told = parseConfig(template(found)).config
  const team = (config: typeof told, name: string) => config.teams.find(item => item.name === name)
  const { config, problems } = parseConfig(
    ['max_rounds: 5', 'teams:', '  testers: { model: sonnet, effort: low, max: 1, prompt: Be brief., paths: ["x/**"] }', '  reviewers: { min: 0 }'].join('\n'),
    told,
  )

  expect(problems).toEqual([])
  expect(config.maxRounds).toBe(5)
  // What the project told stays where the file is silent.
  expect(team(config, 'implementers')).toEqual(team(told, 'implementers'))
  expect(config.test).toEqual(told.test)
  expect(team(config, 'reviewers')?.min).toBe(0)

  // The built-in testers stay off: each toolchain's team takes who runs it and how many, and keeps its files.
  expect([team(config, 'testers')?.max, team(config, 'testers')?.effort]).toEqual([0, 'medium'])

  for (const name of ['testers-node', 'testers-rust']) {
    const [mine, before] = [team(config, name), team(told, name)]

    expect([mine?.model, mine?.effort, mine?.min, mine?.max]).toEqual(['sonnet', 'low', 1, 1])
    expect(mine?.prompt).toBe(before?.prompt + '\n\nBe brief.')
    expect([mine?.paths, mine?.test]).toEqual([before?.paths, before?.test])
  }

  // A toolchain's team named itself is that team's alone, and has the last word.
  const named = parseConfig('teams: { testers: { effort: low }, testers-rust: { effort: xhigh } }', told).config

  expect([team(named, 'testers-node')?.effort, team(named, 'testers-rust')?.effort]).toEqual(['low', 'xhigh'])
  // A wrong value is named once, though it is read for each team.
  expect(parseConfig('teams: { testers: { effort: fast } }', told).problems).toEqual(['teams.testers.effort must be one of low, medium, high, xhigh, max'])
  // The starter sets nothing.
  expect(parseConfig(GLOBAL_TEMPLATE, told)).toEqual({ config: told, problems: [] })
})

test('what save keeps of a project is the person\'s own, and fits any other project', () => {
  const nodeAndRust = detect(['web/', 'web/package.json', 'web/src/', 'backend/', 'backend/Cargo.toml', 'backend/src/', 'backend/src/lib.rs'], {
    'web/package.json': JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '^29' } }),
  })
  const written = template(nodeAndRust)

  // A file as init wrote it sets nothing apart, whatever the project holds.
  expect(portable(DEFAULT_CONFIG)).toBe(null)
  expect(portable(parseConfig(written).config)).toBe(null)

  // The person's own: rounds, efforts everywhere, one agent fewer for the implementers.
  const mine = 'max_rounds: 5\n' + written.replaceAll('effort: medium', 'effort: low').replace('    min: 1\n    max: 2\n', '    min: 1\n    max: 1\n')
  const saved = portable(parseConfig(mine).config) ?? ''
  const set = saved.split('\n').filter(line => line !== '' && !line.startsWith('#'))

  expect(set).toEqual([
    'max_rounds: 5',
    'orchestrator:',
    '  effort: low',
    'teams:',
    '  critics:',
    '    effort: low',
    '  implementers:',
    '    max: 1',
    '    effort: low',
    // Each toolchain has its testers here and the built-in team is off: that is not said of other projects.
    '  testers:',
    '    effort: low',
    '  reviewers:',
    '    effort: low',
  ])

  // Laid over another project, it leaves what was read off that project as it is.
  const other = parseConfig(
    template(
      detect(['package.json', 'pnpm-lock.yaml', 'src/', 'src/index.ts', 'tests/', 'tests/index.test.ts'], {
        'package.json': JSON.stringify({ scripts: { test: 'vitest' }, devDependencies: { vitest: '^3' } }),
      }),
    ),
  ).config
  const laid = parseConfig(saved, other)
  const project = (config: typeof other) => [config.test, config.teams.map(team => [team.name, team.paths, team.test, team.prompt, team.min])]

  expect(laid.problems).toEqual([])
  expect(project(laid.config)).toEqual(project(other))
  expect(other.test.command).toBe('pnpm exec vitest run')
  expect(laid.config.maxRounds).toBe(5)
  expect(laid.config.teams.map(team => [team.name, team.max, team.effort])).toEqual([['critics', 3, 'low'], ['implementers', 1, 'low'], ['testers', 2, 'low'], ['reviewers', 3, 'low']])

  // And over a project with a tester team for each toolchain, those teams stay on.
  const both = parseConfig(saved, parseConfig(written).config).config

  expect(both.teams.filter(team => team.base === 'testers').map(team => [team.name, team.max, team.effort])).toEqual([['testers', 0, 'medium'], ['testers-node', 2, 'low'], ['testers-rust', 2, 'low']])
})

test('the file /atelier init writes reads back as the defaults', () => {
  expect(parseConfig(TEMPLATE)).toEqual({ config: DEFAULT_CONFIG, problems: [] })
})

test('a project with one toolchain has its tests and its paths read off it', () => {
  const found = detect(
    ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'src/', 'src/index.ts', 'tests/', 'tests/index.test.ts', 'README.md'],
    { 'package.json': JSON.stringify({ scripts: { test: 'vitest' }, devDependencies: { vitest: '^3', typescript: '^5' } }) },
  )

  expect(found.map(one => [one.kind, one.root, one.label, one.test, one.taskTest])).toEqual([
    // A bare vitest would wait for changes: it is run once instead.
    ['node', '', 'TypeScript, vitest, pnpm', 'pnpm exec vitest run', 'pnpm exec vitest run {paths}'],
  ])

  const { config, problems } = parseConfig(template(found))
  const team = (name: string) => config.teams.find(item => item.name === name)

  expect(problems).toEqual([])
  expect(config.test).toEqual({ command: 'pnpm exec vitest run', timeoutSeconds: 600 })
  expect(team('implementers')?.paths).toEqual(['src/**'])
  expect(team('testers')?.paths).toEqual(['tests/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*'])
  expect(team('testers')?.prompt.includes('They are written with vitest.')).toBe(true)
  expect(teamsAt(config, 'build').map(item => item.name)).toEqual(['implementers', 'testers'])
})

test('a project with several toolchains has one tester team for each', () => {
  const found = detect(
    [
      // The root's package.json holds tooling alone, and a workspace's member is its workspace's.
      'package.json',
      'web/', 'web/package.json', 'web/yarn.lock', 'web/src/', 'web/packages/', 'web/packages/ui/', 'web/packages/ui/package.json',
      'backend/', 'backend/Cargo.toml', 'backend/src/', 'backend/src/lib.rs',
      'api/', 'api/pyproject.toml', 'api/uv.lock', 'api/app/', 'api/app/__init__.py', 'api/tests/',
    ],
    {
      'package.json': JSON.stringify({ devDependencies: { husky: '^9' } }),
      'web/package.json': JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '^29' } }),
      'web/packages/ui/package.json': JSON.stringify({ scripts: { test: 'jest' } }),
      'api/pyproject.toml': '[dependency-groups]\ndev = ["pytest>=8"]\n',
    },
  )

  expect(found.map(one => [one.team, one.root, one.test, one.taskTest])).toEqual([
    ['testers-node', 'web', 'cd web && yarn test', ''],
    ['testers-rust', 'backend', 'cd backend && cargo test', ''],
    ['testers-python', 'api', 'cd api && uv run pytest', ''],
  ])

  const { config, problems } = parseConfig(template(found))
  const rust = config.teams.find(item => item.name === 'testers-rust')

  expect(problems).toEqual([])
  // No command for the whole project: each team runs its own.
  expect(config.test.command).toBe('')
  expect(teamsAt(config, 'build').map(item => item.name)).toEqual(['implementers', 'testers-node', 'testers-rust', 'testers-python'])
  expect(config.teams.find(item => item.name === 'implementers')?.paths).toEqual(['web/src/**', 'web/packages/**', 'backend/src/**', 'api/app/**'])
  expect([rust?.base, rust?.stage, rust?.isBuiltin, rust?.min, rust?.max, rust?.permissionMode]).toEqual(['testers', 'build', false, 1, 2, 'acceptEdits'])
  expect(rust?.paths).toEqual(['backend/tests/**', 'backend/**/tests/**'])
  expect(rust?.test).toEqual({ command: 'cd backend && cargo test' })
  expect(rust?.description).toBe('Write the tests of backend/ (Rust, cargo) from the contract, never the code.')
  expect(config.teams.find(item => item.name === 'testers-python')?.prompt.includes('files named test_*.py')).toBe(true)
})

test('a repository of Claude Code plugins is tested by Claude Code itself', () => {
  // No package.json and no build: the manifests are the plugins' own.
  const found = detect(
    [
      '.claude-plugin/', '.claude-plugin/marketplace.json', 'README.md', 'mods/',
      'mods/atelier/', 'mods/atelier/.claude-plugin/', 'mods/atelier/.claude-plugin/plugin.json', 'mods/atelier/hooks/', 'mods/atelier/types/', 'mods/atelier/tests/', 'mods/atelier/tsconfig.json',
      'mods/skills-only/', 'mods/skills-only/.claude-plugin/', 'mods/skills-only/.claude-plugin/plugin.json', 'mods/skills-only/skills/',
    ],
    {},
  )

  expect(found.map(one => [one.kind, one.root, one.label, one.manifest])).toEqual([['plugin', '', 'Claude Code plugins (2)', '.claude-plugin/marketplace.json']])
  // A plugin without tests is validated alone.
  expect(found[0]?.test).toBe('claude plugin validate mods/atelier && claude plugin test mods/atelier && claude plugin validate mods/skills-only')
  expect(found[0]?.sources).toEqual(['mods/atelier/hooks/**', 'mods/atelier/types/**', 'mods/skills-only/skills/**'])
  expect(found[0]?.tests).toEqual(['mods/atelier/tests/**', 'mods/skills-only/tests/**', '**/*.test.{ts,tsx}'])
  expect(parseConfig(template(found)).problems).toEqual([])
  // One plugin alone is its own repository.
  expect(detect(['.claude-plugin/', '.claude-plugin/plugin.json', 'hooks/', 'tests/'], {}).map(one => one.test)).toEqual(['claude plugin validate . && claude plugin test .'])
})

test('a project atelier knows no toolchain of keeps the defaults, and its make test', () => {
  expect(detect(['notes.txt'], {})).toEqual([])
  expect(template([])).toBe(TEMPLATE)

  const made = detect(['Makefile', 'main.zig'], { Makefile: 'build:\n\tzig build\ntest:\n\tzig build test\n' })
  const { config, problems } = parseConfig(template(made))

  expect(problems).toEqual([])
  expect(config.test.command).toBe('make test')
  expect(config.teams.map(team => team.paths)).toEqual(DEFAULT_CONFIG.teams.map(team => team.paths))
  // A team of the project's that extends none needs its own stage and prompt.
  expect(parseConfig('teams: { qa: { extends: nobody } }').problems).toEqual([
    'teams.qa.extends must be one of critics, implementers, testers, reviewers',
    'teams.qa is a team of your own: it needs a stage (design, build, review) and a prompt, its instructions, or extends: one of critics, implementers, testers, reviewers',
  ])
})

test('a card moves with its teams and the verdict of the tests', () => {
  const both = (implementers: Task['sides'][string], testers: Task['sides'][string]) => ({ ...TASK, sides: { implementers, testers } })

  expect(columnOf(TASK)).toBe('backlog')
  expect(columnOf(both('working', 'pending'))).toBe('working')
  expect(columnOf(both('reported', 'reported'))).toBe('ready')
  expect(columnOf({ ...both('reported', 'reported'), verdict: 'red' })).toBe('failing')
  // A fix under way takes a failing card back to In progress.
  expect(columnOf({ ...both('working', 'reported'), verdict: 'red' })).toBe('working')
  expect(columnOf({ ...TASK, verdict: 'green' })).toBe('passing')

  const run: Run = {
    id: 'r1',
    specPath: 'spec.md',
    startedAt: 0,
    phase: 'running',
    stage: 'build',
    stages: DEFAULT_CONFIG.stages,
    passes: [
      { id: 1, stage: 'build', state: 'over', verdict: 'pass', startedAt: 1000, endedAt: 1500, from: '', sent: '', report: 'Built.', fix: '', decide: '', answer: '', outcome: 'passed' },
      { id: 2, stage: 'tests', state: 'over', verdict: 'fail', startedAt: 1500, endedAt: 1800, from: '', sent: '', report: 'exit 1', fix: 'exit 1', decide: '', answer: '', outcome: 'sent back to build, round 2 of 3' },
      { id: 3, stage: 'build', state: 'working', verdict: null, startedAt: 1800, endedAt: null, from: 'tests', sent: 'exit 1', report: '', fix: '', decide: '', answer: '', outcome: '' },
    ],
    returns: { tests: 2 },
    granted: {},
    returning: [{ from: 'tests', to: 'build', round: 2, rounds: 3 }],
    tasks: [TASK],
    workers: [],
    questions: [],
    log: [
      { at: 1000, text: 'run started with 1 task' },
      { at: 2000, text: 'testers-1 started on T1', detail: 'm1.md' },
    ],
    tests: null,
    base: 'a'.repeat(40),
    layer: '',
    cwd: '',
    branch: '',
  }
  const board = { runs: [run], design: [], focus: { ref: '#12', title: 'Retries' }, isEnabled: true, now: 5000, refreshSeconds: 3 }
  const html = renderBoard({ ...board, changes: {}, messages: {} })

  expect(html.includes('Retry &lt;policy&gt;')).toBe(true)
  expect(html.includes('#12 Retries')).toBe(true)
  expect(html.includes('testers: pending')).toBe(true)
  expect(html.includes('location.reload()},3000')).toBe(true)
  // The stage the run is at, and the return under way.
  expect(html.includes('tests sent back to build, round 2 of 3')).toBe(true)
  expect(html.includes('<h2>Stages</h2>')).toBe(true)
  // Nothing was read of the working tree, and no message is known: no section, no entry to open.
  expect(html.includes('<h2>Changes</h2>')).toBe(false)
  expect(html.includes('<details id="m:')).toBe(false)

  const full = renderBoard({
    ...board,
    changes: { r1: { at: 4000, isCut: false, files: parseDiff(DIFF).map(file => ({ ...file, owner: file.path.startsWith('src/') ? 'implementers' : null, taskIds: ['T1'] })) } },
    messages: { 'r1/m1.md': '# Message\n\nWrite the <tests> of T1.' },
  })

  // The log's entry opens on what the agent was given, under the run's id.
  expect(full.includes('<details id="m:r1/m1.md"><summary>')).toBe(true)
  expect(full.includes('Write the &lt;tests&gt; of T1.')).toBe(true)
  // Each file the run changed, with whose it is, its counts and its lines.
  expect(full.includes('2 files changed since the run started')).toBe(true)
  expect(full.includes('<details class="file" id="f:r1/src/retry.ts">')).toBe(true)
  expect(full.includes('<code>src/retry.ts</code><span class="chip">implementers</span><span class="chip">T1</span>')).toBe(true)
  expect(full.includes('<span class="a">+// &lt;done&gt;</span>')).toBe(true)
  expect(full.includes('<span class="d">-gone</span>')).toBe(true)
})

test('a diff is read file by file, with its counts and what each file became', () => {
  const [added, deleted] = parseDiff(DIFF)

  expect([added?.path, added?.status, added?.added, added?.removed]).toEqual(['src/retry.ts', 'added', 2, 0])
  expect(added?.lines).toEqual(['@@ -0,0 +1,2 @@', '+export const retry = () => 1', '+// <done>'])
  expect([deleted?.path, deleted?.status, deleted?.added, deleted?.removed]).toEqual(['tests/old.test.ts', 'deleted', 0, 1])

  // A long file keeps its first lines and the count of the rest.
  expect([parseDiff(DIFF, 1)[0]?.lines.length, parseDiff(DIFF, 1)[0]?.hidden]).toEqual([1, 2])

  const [renamed, binary] = parseDiff(
    ['diff --git a/a.ts b/b.ts', 'similarity index 90%', 'rename from a.ts', 'rename to b.ts', 'diff --git a/logo.png b/logo.png', 'Binary files a/logo.png and b/logo.png differ', ''].join('\n'),
  )

  expect([renamed?.status, renamed?.from, renamed?.path, renamed?.lines.length]).toEqual(['renamed', 'a.ts', 'b.ts', 0])
  expect(binary?.isBinary).toBe(true)
  expect(parseDiff('')).toEqual([])
})

test('/atelier on briefs the lead and shows the band with the subject', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': YAML })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  // Each team that is on has its agent type, with its own model and effort.
  expect(engine.registered.map(spec => spec.name)).toEqual(['orchestrator-build', 'critic', 'implementer', 'tester', 'reviewer', 'docs', 'security'])
  expect(engine.registered.find(spec => spec.name === 'docs')?.model).toBe('sonnet')
  expect(engine.registered.find(spec => spec.name === 'docs')?.effort).toBe('medium')
  expect(String(engine.registered.find(spec => spec.name === 'docs')?.prompt).includes('Write the page of each task under docs/.')).toBe(true)
  expect(engine.registered.find(spec => spec.name === 'orchestrator-build')?.effort).toBe('xhigh')
  expect(engine.registered.map(spec => spec.permissionMode)).toEqual([undefined, undefined, 'acceptEdits', 'acceptEdits', undefined, 'acceptEdits', undefined])

  const turnedOn = await $.command.run(command('on'))

  expect(turnedOn.text?.includes('atelier is on')).toBe(true)
  // The board is written from the first moment, and git never sees it.
  await engine.tick()
  expect(engine.files.get(IGNORE)).toBe(KEPT_OUT)
  expect(engine.files.get('.atelier/runs/board.html')?.includes('<title>atelier')).toBe(true)
  // The reply is the config in force and the tests; the teams and the run are /atelier status's.
  expect(turnedOn.text).toBe('atelier is on: the main loop is the design lead.\nConfig: .atelier/atelier.yml\nTests: npm test')
  expect((await $.command.run(command('status'))).text?.includes('docs (build, 0-2, writes, sonnet, medium)')).toBe(true)
  expect((await $.command.run(command('reload'))).text).toBe('Config: .atelier/atelier.yml\nTests: npm test')
  expect(turnedOn.context?.[0]?.includes('design lead of a software factory')).toBe(true)
  expect(turnedOn.context?.[0]?.includes('atelier:critic (1 to 2 at once; at least 1 must have read a spec')).toBe(true)
  expect(turnedOn.context?.[0]?.includes('- docs: Write the user documentation of each task.')).toBe(true)

  await $.tool.call(call('focus', { title: 'Retry policy', ref: '#123' }))

  // Each message of the person's then carries where things stand.
  const sent = await $.prompt.submit(typed('What about backoff?'))

  expect(sent.context?.at(-1)?.includes('#123 Retry policy')).toBe(true)

  for (const surface of ['terminal', 'desktop', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const rows = (await ui.findAll({ type: 'Text' })).map(row => row.text).join('\n')

    expect(rows.includes('ATELIER')).toBe(true)
    expect(rows.includes('#123 Retry policy')).toBe(true)
    expect(rows.includes('● design')).toBe(true)
    await ui.unmount()
  }
})

test('with atelier off there is no band, no note and no run', async ($, on) => {
  world(on, { '.atelier/specs/retry.md': '# Retry' })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine</Text>
  })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  expect((await $.prompt.submit(typed('hello'))).context ?? []).toEqual([])
  expect((await $.tool.run(START)).deny?.includes('atelier is off')).toBe(true)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })

  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

test('the lead of a workflow whose stages write code is told that code goes through the atelier, and of no other mod', async ($, on) => {
  world(on, { '.atelier/atelier.yml': 'test:\n  command: npm test' })

  await $.session.start(SESSION)

  const brief = (await $.command.run(command('on'))).context?.[0] ?? ''

  // The sentence names no mod whose note it overrides: whatever note it is, code goes through a run.
  expect(brief.includes('whatever another note asks of you: in this session, code goes through the atelier')).toBe(true)
  expect(brief.includes('Do not write the code or the tests yourself and do not hand them to any other agent, whatever another note asks of you: in this session, code goes through the atelier.')).toBe(true)
  expect(brief.includes('effort-router')).toBe(false)

  // The same of the brief written from a config, the defaults and a project's own teams alike.
  for (const config of [DEFAULT_CONFIG, parseConfig(YAML).config]) {
    expect(leadBrief(config).includes('whatever another note asks of you: in this session, code goes through the atelier')).toBe(true)
    expect(leadBrief(config).includes('effort-router')).toBe(false)
  }
})

test('nothing atelier gives a model names effort-router: its agent types, its tools, the line each message carries, what a run tells its agents and its lead from its start to its end', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'test:\n  command: npm test', '.atelier/specs/retry.md': '# Retry\nretry(fn, times) calls fn again.' })
  const names = (text: string): boolean => text.includes('effort-router')

  await $.session.start(SESSION)

  // The orchestrators' and the teams' agent types, and the tools with what describes them.
  expect(engine.registered.map(spec => spec.name)).toEqual(['orchestrator-build', 'critic', 'implementer', 'tester', 'reviewer'])
  expect(names(JSON.stringify(engine.registered))).toBe(false)
  expect(engine.tools.length > 0).toBe(true)
  expect(names(JSON.stringify(engine.tools))).toBe(false)

  // The same prompts written from a config with teams and prompts of the project's own.
  const { config } = parseConfig(YAML)

  for (const team of config.teams) {
    expect(names(teamPrompt(team, config))).toBe(false)
  }

  for (const stage of config.stages.filter(stage => stage.mode === 'orchestrated')) {
    expect(names(orchestratorPrompt(config, stage))).toBe(false)
  }

  // The lead's brief, then the line each of the person's messages carries.
  const turnedOn = await $.command.run(command('on'))

  expect((turnedOn.context ?? []).length > 0).toBe(true)
  expect(names((turnedOn.context ?? []).join('\n'))).toBe(false)

  const sent = await $.prompt.submit(typed('What about backoff?'))

  expect((sent.context ?? []).length > 0).toBe(true)
  expect(names((sent.context ?? []).join('\n'))).toBe(false)

  // A run, from its start to its last message. Every text the mod hands a model on the way is kept here:
  // what its tools answer, what a report is answered with, then what it sends and what it starts its agents with.
  const given: string[] = []
  const reporting = async (agentId: string, type: string, text: string): Promise<void> => {
    given.push(JSON.stringify(await $.agent.report(report(agentId, type, text))))
  }
  const started = await $.tool.run(starting(TASKS))

  expect(String(started.result).startsWith('Run retry-')).toBe(true)
  given.push(String(started.result))
  await engine.settle()

  const id = runOf(engine).id
  const orch = engine.agent('build orchestrator')?.agentId ?? ''
  const dispatched = $.tool.call(call('dispatch', {}, orch))

  await engine.settle(2)

  const [impl1 = '', impl2 = ''] = engine.agents('atelier:implementer').map(agent => agent.agentId)
  const testers = engine.agents('atelier:tester').map(agent => agent.agentId)

  expect([impl1 === '', impl2 === '', testers.length]).toEqual([false, false, 2])
  await reporting(impl1, 'atelier:implementer', 'wrote src/retry.ts')
  await reporting(impl2, 'atelier:implementer', 'wrote src/backoff.ts')

  for (const tester of testers) {
    await reporting(tester, 'atelier:tester', 'wrote the tests')
  }

  const reports = String((await dispatched).result)

  expect(reports.includes('implementers-1 (T1): completed')).toBe(true)
  given.push(reports)

  // The tests fail: the run goes back to build, whose orchestrator has the agent that wrote T1 fix it.
  engine.setExit(1)
  await reporting(orch, 'atelier:orchestrator-build', 'Built T1 and T2.')
  await engine.settle()
  expect(engine.commands).toEqual(['sh -c npm test'])

  const fed = $.tool.call(call('feedback', { items: [{ team: 'implementers', task_ids: ['T1'], message: 'retry(fn, 2) called fn once.' }] }, orch))

  await engine.settle(2)
  await reporting(impl1, 'atelier:implementer', 'fixed the loop')

  const fixed = String((await fed).result)

  expect(fixed.includes('fixed the loop')).toBe(true)
  given.push(fixed)

  // They pass: the review reads the result, and sends the run back to build once.
  engine.setExit(0)
  await reporting(orch, 'atelier:orchestrator-build', 'Fixed T1.')
  await engine.settle()

  const status = String((await $.tool.call(call('status'))).result)

  expect(status.includes('T1 Retry policy: passing')).toBe(true)
  given.push(status)

  const first = engine.agents('atelier:reviewer')

  expect(first.length).toBe(3)
  await reporting(first[0]?.agentId ?? '', 'atelier:reviewer', 'Read all of it.\n\n## To fix\n- src/retry.ts:3 counts the first call.\n\n## To decide\n- Should retry log each attempt?')
  await reporting(first[1]?.agentId ?? '', 'atelier:reviewer', 'No bug found.\n\n## To fix\nNone.\n\n## To decide\nNone.')
  await reporting(first[2]?.agentId ?? '', 'atelier:reviewer', 'The tests cover it.')
  await engine.settle()

  // Build and tests again, then the second review, whose return is used: the run goes on to its end.
  await reporting(orch, 'atelier:orchestrator-build', 'Fixed the count.')
  await engine.settle()

  const second = engine.agents('atelier:reviewer').slice(3)

  expect(second.length).toBe(3)
  await reporting(second[0]?.agentId ?? '', 'atelier:reviewer', '## To fix\n- backoff reads as a noun.\n\n## To decide\nNone.')
  await reporting(second[1]?.agentId ?? '', 'atelier:reviewer', 'Fine.')
  await reporting(second[2]?.agentId ?? '', 'atelier:reviewer', 'Fine.')
  await engine.settle()
  expect(runOf(engine).phase).toBe('done')

  // What the mod sent to agents at work: what the tests sent back, the orchestrator's feedback, what the review sent back.
  const sentBack = engine.messages.filter(message => message.to === orch).map(message => message.text)
  const feedback = engine.messages.filter(message => message.to === impl1).map(message => message.text)

  expect(sentBack.map(text => text.slice(0, text.indexOf('.') + 1))).toEqual([
    'The run came back to your stage: tests sent this back, round 1 of 3.',
    'The run came back to your stage: review sent this back, round 1 of 1.',
  ])
  expect(feedback.length).toBe(1)
  expect(engine.messages.length).toBe(3)

  // What each agent was started with: the build stage's orchestrator and teams, then the reviewers of both rounds,
  // who read what build and the tests reported.
  const briefs = engine.spawned.map(agent => agent.description + '\n' + agent.prompt)
  const reviews = engine.agents('atelier:reviewer').map(agent => agent.prompt)

  expect(engine.spawned.map(agent => agent.type)).toEqual([
    'atelier:orchestrator-build',
    'atelier:implementer',
    'atelier:implementer',
    'atelier:tester',
    'atelier:tester',
    ...reviews.map(() => 'atelier:reviewer'),
  ])
  expect(reviews.length).toBe(6)
  expect(reviews.every(prompt => prompt.includes('### tests (passed)\n\n$ npm test\nsuite output\n[exit 0]'))).toBe(true)
  expect(reviews[3]?.includes('## What this stage asked to fix the last time it worked')).toBe(true)

  // What reached the lead: the one message that ends the run, and the report it names. What the person typed is not the mod's.
  const toLead = engine.prompts.filter(text => text !== 'What about backoff?')
  const written = engine.files.get('.atelier/runs/' + id + '/report.md') ?? ''

  expect(toLead.length).toBe(1)
  expect(toLead[0]?.startsWith('Run ' + id + ' is done: it went through build, tests, review.')).toBe(true)
  expect(toLead[0]?.includes('### Still to fix\n\n### reviewers:spec, round 2\n\n- backoff reads as a noun.')).toBe(true)
  expect(written.includes('- Should retry log each attempt?')).toBe(true)

  // None of it names effort-router.
  expect(given.length).toBe(18)
  expect(given.every(text => text.length > 0)).toBe(true)

  for (const text of [...given, ...sentBack, ...feedback, ...briefs, ...toLead, written]) {
    expect(names(text)).toBe(false)
  }
})

test('a report is sorted by the headings its stage declares, and what the stage does not declare stays in it', () => {
  expect(sortReport('Read it all.\n\n## To fix\n- a\n\n## To decide\n- b')).toEqual({ fix: '- a', decide: '- b', rest: 'Read it all.' })
  // The headings are known under another level, in bold, and under an earlier version's names; a part with nothing in it is empty.
  expect(sortReport('### **Quick Fix**:\nNone.\n\n## For the lead\n- b\n### detail\nmore')).toEqual({ fix: '', decide: '- b\n### detail\nmore', rest: '' })
  // Nothing is to fix, and nothing kept, that is not under its heading.
  expect(sortReport('No injection found.')).toEqual({ fix: '', decide: '', rest: 'No injection found.' })

  const review = DEFAULT_CONFIG.stages.find(stage => stage.name === 'review')
  const build = DEFAULT_CONFIG.stages.find(stage => stage.name === 'build')

  if (review === undefined || build === undefined) {
    throw new Error('the default stages have a build and a review')
  }

  expect(partsOf(review, 'Fine.\n\n## To fix\n- a\n\n## To decide\nNone.')).toEqual({ report: 'Fine.', fix: '- a', decide: '' })
  // A stage that declares nothing keeps its report whole; one that keeps no decision keeps that part in its report.
  expect(partsOf(build, 'Built.\n\n## To fix\n- a')).toEqual({ report: 'Built.\n\n## To fix\n- a', fix: '', decide: '' })
  expect(partsOf({ ...review, decisions: null }, 'Fine.\n\n## To fix\n- a\n\n## To decide\n- b')).toEqual({ report: 'Fine.\n\n## To decide\n\n- b', fix: '- a', decide: '' })
})

test('the default pipeline: build, the tests sent back to build, the review sent back once, then one message to the lead', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'test:\n  command: npm test', '.atelier/specs/retry.md': '# Retry\nretry(fn, times) calls fn again.' })

  engine.setDiff('a'.repeat(40), DIFF)
  await $.session.start(SESSION)

  // One orchestrator per stage that has one, with its stage's settings and tools, then the teams.
  expect(engine.registered.map(spec => spec.name)).toEqual(['orchestrator-build', 'critic', 'implementer', 'tester', 'reviewer'])
  expect(engine.registered[0]?.tools).toEqual(['Read', 'Grep', 'Glob', 'mcp__atelier__dispatch', 'mcp__atelier__feedback', 'mcp__atelier__mark', 'mcp__atelier__escalate'])
  expect(String(engine.registered[0]?.prompt).includes('The atelier may wake you later with what tests and review sent back to your stage')).toBe(true)

  // The reviewers sort what they find under the headings of their stage.
  const reviewer = String(engine.registered.find(spec => spec.name === 'reviewer')?.prompt)

  expect(reviewer.includes('and the tests pass.')).toBe(true)
  expect(reviewer.includes('\n## To fix\nWhat goes back to build to be fixed')).toBe(true)
  expect(reviewer.includes('\n## To decide\nWhat takes the person\'s decision, which reaches them through the design lead at the end of the run.')).toBe(true)

  const brief = (await $.command.run(command('on'))).context?.[0] ?? ''

  // The lead is told the stages in force, each with what it sends back and what it keeps.
  expect(brief.includes('- tests (the test command): Runs \`npm test\`; it passes when that exits 0. When it fails, its output goes back to build, 3 times at most; then you are asked whether to retry, continue or stop.')).toBe(true)
  expect(brief.includes('- review (once the tests pass): reviewers works on it at once, each agent on the same input. What it finds to fix goes back to build, once at most; then the run goes on, and what is left reaches you in its last message. What takes a decision is kept for the run\'s last message.')).toBe(true)

  const started = await $.tool.run(starting(TASKS))

  expect(String(started.result).startsWith('Run retry-')).toBe(true)
  expect(String(started.result).includes('started on 2 tasks. It goes through build, tests, review, starting with build.')).toBe(true)
  expect(String(started.result).includes('Commands: tests: npm test')).toBe(true)
  // The session's timer starts the stage, not the lead's call.
  expect(engine.spawned).toEqual([])
  await engine.settle()

  const id = runOf(engine).id
  const orchestrator = engine.agent('build orchestrator')
  const orch = orchestrator?.agentId ?? ''

  expect(orchestrator?.type).toBe('atelier:orchestrator-build')
  expect(orchestrator?.prompt.startsWith('Run ' + id + ', stage build, 2 tasks.')).toBe(true)
  expect(orchestrator?.prompt.includes('Teams: implementers, testers')).toBe(true)
  // The lead's tools are not the orchestrator's, nor the orchestrator's the lead's.
  expect((await $.tool.call(call('dispatch'))).deny?.includes('Only the orchestrator of a stage')).toBe(true)

  const dispatched = $.tool.call(call('dispatch', {}, orch))

  await engine.settle(2)

  const [impl1, impl2] = engine.agents('atelier:implementer').map(agent => agent.agentId)
  const testers = engine.agents('atelier:tester').map(agent => agent.agentId)

  expect(engine.agents('atelier:implementer').map(named)).toEqual(['atelier implementers-1 on T1', 'atelier implementers-2 on T2'])
  expect(engine.agent('implementers-1')?.prompt.includes('Your files: src/retry.ts')).toBe(true)
  // Each team writes its own files alone, and none the run's records; no agent of a run messages another.
  expect((await $.tool.call(call('Write', { file_path: 'tests/retry.test.ts', content: 'x' }, impl1))).deny?.includes('belongs to the testers')).toBe(true)
  expect((await $.tool.call(call('Write', { file_path: '.atelier/runs/board.html', content: 'x' }, testers[0]))).deny?.includes('records')).toBe(true)
  expect((await $.tool.call(call('Write', { file_path: 'src/retry.ts', content: 'x' }, impl1))).deny).toBe(undefined)
  expect((await $.session.send({ to: impl1, text: 'what does retry return?', origin: { kind: 'model' }, agentId: testers[0] } as never)).isDelivered).toBe(false)
  expect(await $.agent.report(report(impl1 ?? '', 'atelier:implementer', 'wrote src/retry.ts'))).toEqual({ consumed: 'atelier hands this report to the orchestrator of its stage' })
  await $.agent.report(report(impl2 ?? '', 'atelier:implementer', 'wrote src/backoff.ts'))

  for (const tester of testers) {
    await $.agent.report(report(tester, 'atelier:tester', 'wrote the tests'))
  }

  expect(String((await dispatched).result).includes('### implementers-1 (T1): completed\nwrote src/retry.ts')).toBe(true)
  expect(engine.waits.includes('sleep 20')).toBe(true)

  // The orchestrator's report is its stage's: the tests run next, and fail.
  engine.setExit(1)
  expect((await $.agent.report(report(orch, 'atelier:orchestrator-build', 'Built T1 and T2.'))).consumed?.includes('as the build stage\'s')).toBe(true)
  await engine.settle()
  expect(engine.commands).toEqual(['sh -c npm test'])

  // They send the run back to build: the same orchestrator is woken with their output.
  expect(engine.messages.at(-1)?.to).toBe(orch)
  expect(engine.messages.at(-1)?.text.startsWith('The run came back to your stage: tests sent this back, round 1 of 3.\n\n$ npm test\nsuite output\n[exit 1]')).toBe(true)
  expect(runOf(engine).stage).toBe('build')
  expect(engine.files.get('.atelier/runs/board.html')?.includes('tests sent back to build, round 1 of 3')).toBe(true)

  const band = async (): Promise<string> => {
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    const rows = (await ui.findAll({ type: 'Text' })).map(row => row.text).join('\n')

    await ui.unmount()

    return rows
  }

  expect((await band()).includes('● build')).toBe(true)
  expect((await band()).includes('↺ tests sent back to build, round 1 of 3')).toBe(true)

  // It has T1 fixed by the agent that wrote it, under its own id; nothing caps the rounds.
  const fed = $.tool.call(call('feedback', { items: [{ team: 'implementers', task_ids: ['T1'], message: 'retry(fn, 2) called fn once.' }] }, orch))

  await engine.settle(2)
  expect(engine.messages.at(-1)?.to).toBe(impl1)
  await $.agent.report(report(impl1 ?? '', 'atelier:implementer', 'fixed the loop'))
  expect(String((await fed).result).includes('fixed the loop')).toBe(true)
  expect(runOf(engine).tasks.find(task => task.id === 'T1')?.rounds).toBe(1)

  // Green this time: every task passes, and the review reads the result, each reviewer on the same input.
  engine.setExit(0)
  await $.agent.report(report(orch, 'atelier:orchestrator-build', 'Fixed T1.'))
  await engine.settle()
  expect(String((await $.tool.call(call('status'))).result).includes('T1 Retry policy: passing')).toBe(true)

  const first = engine.agents('atelier:reviewer')

  expect(first.map(named)).toEqual(['atelier reviewers:spec', 'atelier reviewers:correctness', 'atelier reviewers:tests'])
  expect(first[0]?.prompt.includes('### build (passed)\n\nFixed T1.')).toBe(true)
  expect(first[0]?.prompt.includes('### tests (passed)\n\n$ npm test\nsuite output\n[exit 0]')).toBe(true)
  expect(first[1]?.prompt.slice(first[1].prompt.indexOf('\n'))).toBe(first[0]?.prompt.slice(first[0].prompt.indexOf('\n')))

  // One finds what is to fix and a question for the person: the review sends the run back to build, once.
  expect((await $.agent.report(report(first[0]?.agentId ?? '', 'atelier:reviewer', 'Read all of it.\n\n## To fix\n- src/retry.ts:3 counts the first call.\n\n## To decide\n- Should retry log each attempt?'))).consumed?.includes('gathers the reports of the review stage')).toBe(true)
  await $.agent.report(report(first[1]?.agentId ?? '', 'atelier:reviewer', 'No bug found.\n\n## To fix\nNone.\n\n## To decide\nNone.'))
  await engine.settle()
  // Not before every reviewer has reported.
  expect(engine.messages.at(-1)?.to).toBe(impl1)
  await $.agent.report(report(first[2]?.agentId ?? '', 'atelier:reviewer', 'The tests cover it.'))
  await engine.settle()

  const back = engine.messages.at(-1)?.text ?? ''

  expect(engine.messages.at(-1)?.to).toBe(orch)
  expect(back.startsWith('The run came back to your stage: review sent this back, round 1 of 1.\n\n### reviewers:spec\n\n- src/retry.ts:3 counts the first call.')).toBe(true)
  expect(back.includes('Should retry log')).toBe(false)
  expect((await band()).includes('↺ review sent back to build, round 1 of 1')).toBe(true)

  // Build and tests again; the second review still finds something, and with its return used the run goes on to its end.
  await $.agent.report(report(orch, 'atelier:orchestrator-build', 'Fixed the count.'))
  await engine.settle()

  const second = engine.agents('atelier:reviewer').slice(3)

  expect(second.map(named)).toEqual(['atelier reviewers:spec, round 2', 'atelier reviewers:correctness, round 2', 'atelier reviewers:tests, round 2'])
  expect(second[0]?.prompt.includes('## What this stage asked to fix the last time it worked\n\n### reviewers:spec\n\n- src/retry.ts:3 counts the first call.')).toBe(true)

  const before = engine.prompts.length

  await $.agent.report(report(second[0]?.agentId ?? '', 'atelier:reviewer', '## To fix\n- backoff reads as a noun.\n\n## To decide\nNone.'))
  await $.agent.report(report(second[1]?.agentId ?? '', 'atelier:reviewer', 'Fine.'))
  await $.agent.report(report(second[2]?.agentId ?? '', 'atelier:reviewer', 'Fine.'))
  await engine.settle()

  // One message ends the run, stage by stage, with what is left and what was kept.
  const last = engine.prompts.slice(before)
  const message = last[0] ?? ''

  expect(last.length).toBe(1)
  expect(message.startsWith('Run ' + id + ' is done: it went through build, tests, review. 2 of 2 tasks green. What each stage reported follows, stage by stage, with what is still to fix (review), and what was kept for the person\'s decision (review) (also in .atelier/runs/' + id + '/report.md).')).toBe(true)
  expect(message.includes('## build: task by task\n\nPassed (it worked 3 times).\n\n### Report\n\nFixed the count.')).toBe(true)
  expect(message.includes('## tests: the test command\n\nPassed (it worked 3 times). It sent back to build 1 time, of the 3 it may.')).toBe(true)
  expect(message.includes('## review: once the tests pass\n\nFailed (it worked 2 times): still found what is to fix with its 1 return to build used; the run went on. It sent back to build 1 time, of the 1 it may.')).toBe(true)
  expect(message.includes('### Still to fix\n\n### reviewers:spec, round 2\n\n- backoff reads as a noun.')).toBe(true)
  expect(message.includes('### Kept for a decision\n\n### reviewers:spec\n\n- Should retry log each attempt?')).toBe(true)
  expect(engine.files.get('.atelier/runs/' + id + '/report.md')?.includes('- Should retry log each attempt?')).toBe(true)
  expect(runOf(engine).phase).toBe('done')
  expect(runOf(engine).returning).toEqual([])

  const board = engine.files.get('.atelier/runs/board.html') ?? ''

  expect(board.includes('<h2>Stages</h2>')).toBe(true)
  expect(board.includes('2 files changed since the run started')).toBe(true)
  expect(board.includes('<code>src/retry.ts</code><span class="chip">implementers</span>')).toBe(true)
  expect((await band()).includes('✓ done')).toBe(true)
  expect((await band()).includes('↺')).toBe(false)
  // A run that is over is not under way: another may start.
  expect((await $.tool.run(starting(TASKS))).deny).toBe(undefined)
})

test('a stage whose returns are used asks the lead: retry, continue or stop', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build, tests]\ntest:\n  command: npm test\nmax_rounds: 1', '.atelier/specs/retry.md': '# Retry' })

  await $.session.start(SESSION)

  const brief = (await $.command.run(command('on'))).context?.[0] ?? ''

  expect(brief.includes('Questions. A message from the atelier may carry a question: from an orchestrator, on what the spec does not settle; from a stage that still fails once its returns are used (answer retry, continue or stop first).')).toBe(true)

  await $.tool.run(starting(TASKS))
  await engine.settle()

  const id = runOf(engine).id
  const orch = engine.agent('build orchestrator')?.agentId ?? ''
  const built = async (text: string): Promise<void> => {
    await $.agent.report(report(orch, 'atelier:orchestrator-build', text))
    await engine.settle()
  }

  engine.setExit(1)
  await built('Built.')
  expect(engine.messages.at(-1)?.text.startsWith('The run came back to your stage: tests sent this back, round 1 of 1.')).toBe(true)
  await built('Fixed.')

  // Its one return used, the tests ask: the run waits on the lead's answer.
  const asked = engine.prompts.at(-1) ?? ''

  expect(asked.startsWith('Run ' + id + ' waits on your answer to q1. tests still fails, with the 1 return to build it has used. What it found:\n\n$ npm test\nsuite output\n[exit 1]')).toBe(true)
  expect(asked.includes('Answer retry (tests sends it back to build once more), continue')).toBe(true)
  expect(runOf(engine).passes.at(-1)?.state).toBe('asking')
  expect(String((await $.tool.call(call('status'))).result).includes('Question q1 waits for an answer: tests still fails')).toBe(true)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })

  expect((await ui.findAll({ type: 'Text' })).map(row => row.text).join('\n').includes('1 question for you')).toBe(true)
  await ui.unmount()

  expect((await $.tool.call(call('answer', { question_id: 'q1', answer: 'maybe later' }))).deny).toBe('Start the answer to q1 with retry, continue or stop; what follows the word goes to the teams with a retry.')
  expect((await $.tool.call(call('answer', { question_id: 'q1', answer: 'Retry: the loop runs once too often.' }))).result).toBe('Recorded: tests sends the run back once more.')
  await engine.settle()

  // retry: one round more, with what the person said.
  expect(engine.messages.at(-1)?.text.startsWith('The run came back to your stage: tests sent this back, round 2 of 2.')).toBe(true)
  expect(engine.messages.at(-1)?.text.includes('The person decided: the loop runs once too often.')).toBe(true)
  expect((await $.tool.call(call('answer', { question_id: 'q1', answer: 'stop' }))).deny?.startsWith('q1 is already answered')).toBe(true)

  await built('Fixed again.')
  expect(engine.prompts.at(-1)?.startsWith('Run ' + id + ' waits on your answer to q2.')).toBe(true)

  // continue: the run goes on past the tests, here to its end, with what is left.
  const before = engine.prompts.length

  expect((await $.tool.call(call('answer', { question_id: 'q2', answer: 'continue' }))).result).toBe('Recorded: the run goes on past tests.')
  await engine.settle()
  expect(engine.prompts.length).toBe(before + 1)
  expect(engine.prompts.at(-1)?.startsWith('Run ' + id + ' is done: it went through build, tests. 0 of 2 tasks green.')).toBe(true)
  expect(engine.prompts.at(-1)?.includes('## tests: the test command\n\nFailed (it worked 3 times): still found what is to fix with its 2 returns to build used; the run went on. It sent back to build 2 times, of the 2 it may.')).toBe(true)
  expect(engine.prompts.at(-1)?.includes('### Still to fix\n\n$ npm test\nsuite output\n[exit 1]')).toBe(true)

  // stop: a second run ends where its tests still fail.
  await $.tool.run(starting(TASKS))
  await engine.settle()

  const next = runOf(engine).id
  const again = engine.agents('atelier:orchestrator-build').at(-1)?.agentId ?? ''

  expect(again).not.toBe(orch)

  for (const text of ['Built.', 'Fixed.']) {
    await $.agent.report(report(again, 'atelier:orchestrator-build', text))
    await engine.settle()
  }

  // A question's id is the session's: the second run's first one is q3.
  expect(engine.prompts.at(-1)?.startsWith('Run ' + next + ' waits on your answer to q3.')).toBe(true)
  expect((await $.tool.call(call('answer', { question_id: 'q3', answer: 'stop, it can wait' }))).result).toBe('Recorded: the run stops, and its last message follows.')
  await engine.settle()
  expect(engine.prompts.at(-1)?.startsWith('Run ' + next + ' stopped at tests: tests still fails after 1 return to build.')).toBe(true)
  expect(runOf(engine).phase).toBe('stopped')
})

test('/atelier stop ends the run with one message, frees the orchestrator, and init leaves an existing file alone', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'test: { command: npm test }\nteams: { testers: { max: 1 } }', '.atelier/specs/retry.md': '# Retry' })

  await $.session.start(SESSION)
  await $.command.run(command('on'))
  // docs is no team of this project: the task that names it is refused.
  expect((await $.tool.run(START)).deny?.includes('"docs", which is no team of this project that takes tasks')).toBe(true)
  await $.tool.run(starting([{ title: 'Retry policy', contract: 'retry(fn, times)' }]))
  await engine.settle()

  const id = runOf(engine).id
  const orch = engine.agent('build orchestrator')?.agentId ?? ''
  const dispatched = $.tool.call(call('dispatch', { team: 'testers' }, orch))

  await engine.settle(2)
  // Outside git a run works in the session's folder: a second one waits for it.
  expect((await $.tool.run(starting(TASKS))).deny).toBe('Run ' + id + ' is still under way, at build. It works in the session\'s folder, and a second run would share it: a run there goes alone. Wait for its last message, or have the person stop it with /atelier stop.')

  const before = engine.prompts.length

  expect((await $.command.run(command('stop'))).text).toBe('Run ' + id + ' is stopped: its last message goes to the design lead. An orchestrator at work ends at its next tool call; an agent mid-task finishes its turn.')
  expect(String((await dispatched).result).includes('testers-1 (T1): stopped')).toBe(true)
  expect((await $.tool.call(call('mark', { task_id: 'T1', verdict: 'green' }, orch))).deny).toBe('The run was stopped. End now with a short final report.')
  await engine.settle()
  expect(engine.prompts.length).toBe(before + 1)
  expect(engine.prompts.at(-1)?.startsWith('Run ' + id + ' stopped at build: the person stopped it. 0 of 1 task green.')).toBe(true)
  expect(engine.prompts.at(-1)?.includes('## build: task by task\n\nStill at work when the run stopped.')).toBe(true)
  // Nothing runs after a stop, and a second one has nothing to stop.
  expect(engine.commands).toEqual([])
  expect((await $.command.run(command('stop'))).text).toBe('No run is under way.')

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })

  expect((await ui.findAll({ type: 'Text' })).map(row => row.text).join('\n').includes('■ build (stopped)')).toBe(true)
  await ui.unmount()

  expect((await $.command.run(command('init'))).text?.includes('already there')).toBe(true)
  expect(engine.files.get('.atelier/atelier.yml')).toBe('test: { command: npm test }\nteams: { testers: { max: 1 } }')
})

test('a command stage that fails and sends nothing back stops the run', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': ['stages:', '  - design', '  - build', '  - name: lint', '    run: npm run lint', '  - tests', 'test: { command: npm test }'].join('\n'),
    '.atelier/specs/retry.md': '# Retry',
  })

  await $.session.start(SESSION)

  const brief = (await $.command.run(command('on'))).context?.[0] ?? ''

  expect(brief.includes('- lint: Runs \`npm run lint\`; it passes when that exits 0. When it fails the run stops: nothing in the run can fix it.')).toBe(true)

  // A command with nothing to run is refused at the start.
  await $.tool.run(starting(TASKS))
  await engine.settle()
  engine.setExit(2)
  await $.agent.report(report(engine.agent('build orchestrator')?.agentId ?? '', 'atelier:orchestrator-build', 'Built.'))
  await engine.settle()

  expect(engine.commands).toEqual(['sh -c npm run lint'])
  expect(engine.prompts.at(-1)?.startsWith('Run ' + runOf(engine).id + ' stopped at lint: lint failed (exit 2), and nothing in the run can fix it: it sends nothing back.')).toBe(true)
  expect(engine.prompts.at(-1)?.includes('## lint\n\nFailed: failed (exit 2).\n\n### Report\n\n$ npm run lint\nsuite output\n[exit 2]')).toBe(true)
  expect(runOf(engine).phase).toBe('stopped')
})

test('a command stage with nothing to run is refused at the start', async ($, on) => {
  world(on, { '.atelier/specs/retry.md': '# Retry' })
  await $.session.start(SESSION)
  await $.command.run(command('on'))

  expect((await $.tool.run(starting(TASKS))).deny).toBe('The tests stage runs a command, and none is known: the project\'s test command goes in test.command in .atelier/atelier.yml. Ask the person which it is and have it written there, then start the run.')
})

test('a stage of one\'s own that declares nothing hands its report on as it is', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': [
      'stages:',
      '  - design',
      '  - name: survey',
      '    description: Map what the spec touches in the codebase.',
      '  - build',
      '  - tests',
      'test: { command: npm test }',
      'teams:',
      '  surveyors: { stage: survey, prompt: List the modules the spec touches., max: 1 }',
    ].join('\n'),
    '.atelier/specs/retry.md': '# Retry',
  })

  await $.session.start(SESSION)

  // Its team reads the spec, before anything is built, and sorts nothing.
  const type = String(engine.registered.find(spec => spec.name === 'surveyors')?.prompt)

  expect(type.startsWith('You are one of the surveyors, a team that reads the spec of a software factory run before anything is built, at its survey stage.')).toBe(true)
  expect(type.includes('## To fix')).toBe(false)
  expect(type.includes('End with a report of what you found')).toBe(true)

  await $.command.run(command('on'))
  await $.tool.run(starting(TASKS))
  await engine.settle()

  // The run starts at its first stage, whatever its mode.
  const surveyor = engine.agent('surveyors-1')

  expect(engine.spawned.length).toBe(1)
  expect(surveyor?.prompt.startsWith('Run ' + runOf(engine).id + '. You work at its survey stage: Map what the spec touches in the codebase.')).toBe(true)
  await $.agent.report(report(surveyor?.agentId ?? '', 'atelier:surveyors', 'Touches src/retry.ts.\n\n## To fix\n- nothing is built yet'))
  await engine.settle()

  // Its report goes on whole: no heading of it is read.
  const orchestrator = engine.agent('build orchestrator')

  expect(orchestrator?.prompt.includes('### survey (passed)\n\n### surveyors-1\n\nTouches src/retry.ts.\n\n## To fix\n- nothing is built yet')).toBe(true)
  await $.agent.report(report(orchestrator?.agentId ?? '', 'atelier:orchestrator-build', 'Built.'))
  await engine.settle()

  const message = engine.prompts.at(-1) ?? ''

  expect(message.startsWith('Run ' + runOf(engine).id + ' is done: it went through survey, build, tests. 2 of 2 tasks green. What each stage reported follows, stage by stage (also in')).toBe(true)
  expect(message.includes('## survey: Map what the spec touches in the codebase.\n\nPassed.')).toBe(true)
  expect(message.includes('Still to fix')).toBe(false)
})

test('a team\'s skills and claude_md reach its agent type only when the file sets them', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': ['teams:', '  testers: { skills: [my-plugin:tdd, code-review], claude_md: false }', '  reviewers: { claude_md: true }'].join('\n'),
  })

  await $.session.start(SESSION)

  const spec = (name: string) => engine.registered.find(item => item.name === name)

  expect(spec('tester')?.skills).toEqual(['my-plugin:tdd', 'code-review'])
  expect(spec('tester')?.omitClaudeMd).toBe(true)
  // Left out, or at its default: the spec carries neither key.
  for (const name of ['implementer', 'reviewer', 'orchestrator-build']) {
    expect(['skills', 'omitClaudeMd'].filter(key => key in (spec(name) ?? {}))).toEqual([])
  }
})

test('an orchestrator\'s skills reach its agent type only when set, a stage\'s own over the config\'s', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': [
      'orchestrator: { skills: [my-plugin:plan] }',
      'stages: [design, build, tests, review, { name: docs, orchestrator: { skills: [] } }, { name: qa, orchestrator: { skills: [qa:explore] } }]',
      'teams:',
      '  writers: { stage: docs, prompt: Write the docs. }',
      '  checkers: { stage: qa, prompt: Check it. }',
    ].join('\n'),
  })

  await $.session.start(SESSION)

  const spec = (name: string) => engine.registered.find(item => item.name === name)

  expect(spec('orchestrator-build')?.skills).toEqual(['my-plugin:plan'])
  expect(spec('orchestrator-qa')?.skills).toEqual(['qa:explore'])
  // An empty list: the spec carries no skills key.
  expect('skills' in (spec('orchestrator-docs') ?? {})).toBe(false)
  // The orchestrator's skills are its own, not its teams'.
  expect('skills' in (spec('implementer') ?? {})).toBe(false)
})

test('the teams of a stage with no orchestrator all start at once, on the same input', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': [
      'test: { command: npm test }',
      'teams:',
      '  reviewers: { angles: [{ name: spec, focus: Does it follow the spec? }] }',
      '  security: { stage: review, description: Read the change for security problems., prompt: Look for injection., max: 1 }',
    ].join('\n'),
    '.atelier/specs/retry.md': '# Retry',
  })

  await $.session.start(SESSION)

  const security = String(engine.registered.find(spec => spec.name === 'security')?.prompt)

  expect(security.startsWith('You are one of the security, a team that reads the result of a software factory run once its tests pass. Read the change for security problems.')).toBe(true)
  expect(security.includes('Look for injection.')).toBe(true)
  expect(security.includes('\n## To fix\n')).toBe(true)
  expect(engine.registered.find(spec => spec.name === 'security')?.disallowedTools).toEqual(['Edit', 'Write', 'NotebookEdit', 'SendMessage', 'Agent'])

  await $.command.run(command('on'))
  await $.tool.run(starting(TASKS))
  await engine.settle()
  await $.agent.report(report(engine.agent('build orchestrator')?.agentId ?? '', 'atelier:orchestrator-build', 'Built.'))
  await engine.settle()

  const [spec, reader] = [engine.agent('reviewers:spec'), engine.agent('security-1')]

  expect([spec?.type, reader?.type]).toEqual(['atelier:reviewer', 'atelier:security'])
  expect(spec?.prompt.includes('Your angle: spec. Does it follow the spec?')).toBe(true)
  // The same input, the angle apart.
  expect(spec?.prompt.slice(spec.prompt.indexOf('\n'))).toBe(reader?.prompt.slice(reader.prompt.indexOf('\n')))
  expect(reader?.prompt.includes('### tests (passed)')).toBe(true)

  await $.agent.report(report(spec?.agentId ?? '', 'atelier:reviewer', 'Fine.\n\n## To fix\nNone.\n\n## To decide\n- Should errors be logged?'))
  await $.agent.report(report(reader?.agentId ?? '', 'atelier:security', 'No injection.'))
  await engine.settle()

  // Nothing to fix: the review passes, and what it kept reaches the lead at the end.
  const message = engine.prompts.at(-1) ?? ''

  expect(message.includes('is done: it went through build, tests, review.')).toBe(true)
  expect(message.includes('## review: once the tests pass\n\nPassed.\n\n### Report\n\n### reviewers:spec\n\nFine.\n\n### security-1\n\nNo injection.')).toBe(true)
  expect(message.includes('### Kept for a decision\n\n### reviewers:spec\n\n- Should errors be logged?')).toBe(true)
})

test('two orchestrated stages: each has its orchestrator, its teams and its tasks', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': [
      'stages:',
      '  - design',
      '  - build',
      '  - name: docs',
      '    description: Document each task.',
      '    orchestrator: { model: sonnet }',
      'teams:',
      '  writers: { stage: docs, description: Write the docs., prompt: Write the docs of each task., paths: ["docs/**"], max: 1 }',
    ].join('\n'),
    '.atelier/specs/retry.md': '# Retry',
  })

  await $.session.start(SESSION)
  expect(engine.registered.map(spec => spec.name)).toEqual(['orchestrator-build', 'orchestrator-docs', 'critic', 'implementer', 'tester', 'writers'])
  expect(engine.registered[1]?.model).toBe('sonnet')
  expect(String(engine.registered[1]?.prompt).startsWith('You are the orchestrator of the docs stage of a software factory run: Document each task.')).toBe(true)
  expect(String(engine.registered[1]?.prompt).includes('The run goes through its stages in this order: build, docs (yours).')).toBe(true)

  await $.command.run(command('on'))

  const tasks = [{ ...TASKS[0], paths: { ...TASKS[0]?.paths, writers: ['docs/retry.md'] } }, TASKS[1]]

  await $.tool.run(starting(tasks))
  await engine.settle()

  const build = engine.agent('build orchestrator')

  expect(build?.prompt.includes('Teams: implementers, testers\n')).toBe(true)
  await $.agent.report(report(build?.agentId ?? '', 'atelier:orchestrator-build', 'Built.'))
  await engine.settle()

  // The second orchestrator takes over, with the tasks its teams take part in.
  const docs = engine.agent('docs orchestrator')
  const orch = docs?.agentId ?? ''

  expect(docs?.type).toBe('atelier:orchestrator-docs')
  expect(docs?.prompt.startsWith('Run ' + runOf(engine).id + ', stage docs, 1 task.')).toBe(true)
  expect(docs?.prompt.includes('### build (passed)\n\nBuilt.')).toBe(true)
  // The first one's stage is over; the second works with its own teams alone.
  expect((await $.tool.call(call('dispatch', {}, build?.agentId ?? ''))).deny).toBe('Your stage is over: the run has moved on. End now with a short final report.')
  expect((await $.tool.call(call('dispatch', { team: 'implementers' }, orch))).deny?.includes('teams of your stage: all, writers.')).toBe(true)

  const dispatched = $.tool.call(call('dispatch', {}, orch))

  await engine.settle(2)

  const writer = engine.agent('writers-1')

  expect(named(writer ?? { description: '' })).toBe('atelier writers-1 on T1')
  expect((await $.tool.call(call('Write', { file_path: 'src/retry.ts', content: 'x' }, writer?.agentId ?? ''))).deny?.includes('belongs to the implementers')).toBe(true)
  await $.agent.report(report(writer?.agentId ?? '', 'atelier:writers', 'wrote docs/retry.md'))
  expect(String((await dispatched).result).includes('writers-1 (T1): completed')).toBe(true)
  await $.agent.report(report(orch, 'atelier:orchestrator-docs', 'Documented T1.'))
  await engine.settle()
  expect(engine.prompts.at(-1)?.includes('is done: it went through build, docs.')).toBe(true)
  expect(engine.prompts.at(-1)?.includes('## docs: Document each task.\n\nPassed.\n\n### Report\n\nDocumented T1.')).toBe(true)
})

test('a stage that keeps decisions now waits on the lead\'s answer, which goes on with the run', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': [
      'stages:',
      '  - design',
      '  - name: audit',
      '    description: Read the spec for what the person must settle.',
      '    decisions: now',
      '  - build',
      'teams:',
      '  auditors: { stage: audit, prompt: Find what the spec leaves open., max: 1 }',
    ].join('\n'),
    '.atelier/specs/retry.md': '# Retry',
  })

  await $.session.start(SESSION)

  const type = String(engine.registered.find(spec => spec.name === 'auditors')?.prompt)

  expect(type.includes('\n## To decide\nWhat takes the person\'s decision, which the design lead asks them before the run goes on.')).toBe(true)
  expect(type.includes('## To fix')).toBe(false)

  await $.command.run(command('on'))
  await $.tool.run(starting(TASKS))
  await engine.settle()

  const id = runOf(engine).id

  await $.agent.report(report(engine.agent('auditors-1')?.agentId ?? '', 'atelier:auditors', 'Read it.\n\n## To decide\n- Should times count the first call?'))
  await engine.settle()

  // The run waits: nobody starts on the build.
  expect(engine.prompts.at(-1)?.startsWith('Run ' + id + ' waits on your answer to q1. audit keeps what takes the person\'s decision, and the run waits on it:\n\n### auditors-1\n\n- Should times count the first call?')).toBe(true)
  await engine.settle()
  expect(engine.agent('build orchestrator')).toBe(undefined)

  expect((await $.tool.call(call('answer', { question_id: 'q1', answer: 'No: times counts the retries only.' }))).result).toBe('Recorded: the run goes on with the person\'s decisions.')
  await engine.settle()

  const orchestrator = engine.agent('build orchestrator')

  expect(orchestrator?.prompt.includes('### audit (passed)\n\n### auditors-1\n\nRead it.\n\nThe person decided: No: times counts the retries only.')).toBe(true)
  await $.agent.report(report(orchestrator?.agentId ?? '', 'atelier:orchestrator-build', 'Built.'))
  await engine.settle()
  expect(engine.prompts.at(-1)?.includes('### Kept for a decision\n\n### auditors-1\n\n- Should times count the first call?\n\nThe person decided: No: times counts the retries only.')).toBe(true)
})

test('a pipeline with no orchestrated stage starts with the spec alone', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, review]', '.atelier/specs/retry.md': '# Retry' })

  await $.session.start(SESSION)
  expect(engine.registered.map(spec => spec.name)).toEqual(['critic', 'reviewer'])
  // Nothing is built before them: the reviewers read the spec.
  expect(String(engine.registered[1]?.prompt).startsWith('You are a reviewer in a software factory run. Nothing is built when you read')).toBe(true)

  const brief = (await $.command.run(command('on'))).context?.[0] ?? ''

  expect(brief.includes('call mcp__atelier__start with the spec\'s path alone, and no tasks: no stage of this workflow hands out tasks.')).toBe(true)
  expect(brief.includes('- review: reviewers works on it at once, each agent on the same input.')).toBe(true)
  expect(brief.includes('Contract.')).toBe(false)
  expect(brief.includes('code goes through the atelier')).toBe(false)

  expect((await $.tool.run(starting(TASKS))).deny).toBe('No stage of this workflow hands out tasks (its stages: review): start the run with the spec alone, without tasks.')
  expect(String((await $.tool.run(starting())).result).includes('started on the spec alone. It goes through review, starting with review.')).toBe(true)
  await engine.settle()

  const reviewers = engine.agents('atelier:reviewer')

  expect(reviewers.length).toBe(3)
  expect(reviewers[0]?.prompt.includes('The tasks of the run')).toBe(false)

  for (const agent of reviewers) {
    await $.agent.report(report(agent.agentId, 'atelier:reviewer', 'Clear enough.'))
  }

  await engine.settle()
  expect(engine.prompts.at(-1)?.startsWith('Run ' + runOf(engine).id + ' is done: it went through review. What each stage reported follows')).toBe(true)
})

test('a run an earlier version left under way is marked stopped as atelier loads', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'test: { command: npm test }', '.atelier/specs/retry.md': '# Retry' })
  const old = {
    id: 'old-1',
    specPath: '.atelier/specs/retry.md',
    startedAt: 0,
    phase: 'build',
    maxRounds: 3,
    tasks: [TASK],
    workers: [{ id: 'a9', team: 'orchestrator', stage: 'orchestrator', label: 'orchestrator', taskIds: [], status: 'running', startedAt: 0, endedAt: null, runs: 1 }],
    questions: [],
    log: [{ at: 0, text: 'run started with 1 task' }],
    tests: { at: 0, command: 'npm test', exitCode: 1, taskId: null },
    reviews: [],
  }

  stored(on, old)
  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await engine.settle()

  const run = runOf(engine)

  expect([run.phase, run.stage, run.passes, run.returning]).toEqual(['stopped', 'build', [], []])
  expect(run.log.at(-1)?.text).toBe('stopped as atelier loaded: an earlier version started this run, and this one cannot take it on. Start a new run from its spec.')
  expect(run.tests).toEqual({ at: 0, command: 'npm test', exitCode: 1 })
  // Its orchestrator, if it still works, is told so; nothing moves the run on, and a new one may start.
  expect((await $.tool.call(call('dispatch', {}, 'a9'))).deny).toBe('The run was stopped. End now with a short final report.')
  expect(engine.spawned).toEqual([])
  expect(String((await $.tool.call(call('status'))).result).includes('Run old-1 (.atelier/specs/retry.md): stopped at build')).toBe(true)
  expect((await $.tool.run(starting(TASKS))).deny).toBe(undefined)
})

test('a run an earlier version ended is still shown, its reviews as its stages\' reports', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'test: { command: npm test }' })
  const old = {
    id: 'old-2',
    specPath: '.atelier/specs/retry.md',
    startedAt: 0,
    phase: 'done',
    stage: 'review',
    stages: [
      { name: 'design', isBuiltin: true, description: '', kind: 'design' },
      { name: 'build', isBuiltin: true, description: '', kind: 'build' },
      { name: 'review', isBuiltin: true, description: '', kind: 'check' },
    ],
    checks: [{ stage: 'review', quickFixes: 1 }],
    maxRounds: 3,
    tasks: [{ ...TASK, verdict: 'green' }],
    workers: [],
    questions: [],
    log: [],
    tests: null,
    reviews: [{ label: 'reviewers:spec', status: 'completed', text: 'Good.\n\n## Quick fixes\n- a typo\n\n## For the design lead\n- naming', stage: 'review' }],
    base: null,
  }

  stored(on, old)
  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await engine.settle()

  const run = runOf(engine)

  expect(run.phase).toBe('done')
  expect(run.stages.map(stage => stage.mode)).toEqual(['lead', 'orchestrated', 'parallel'])
  expect(run.passes.map(pass => [pass.stage, pass.report, pass.fix, pass.decide])).toEqual([['review', '### reviewers:spec (completed)\n\nGood.', '### reviewers:spec\n\n- a typo', '### reviewers:spec\n\n- naming']])
  expect(run.log).toEqual([])
  expect(engine.files.get('.atelier/runs/board.html')?.includes('<h2>Stages</h2>')).toBe(true)
  expect(String((await $.tool.call(call('status'))).result).includes('Run old-2 (.atelier/specs/retry.md): done')).toBe(true)
})

test('an orchestrator that cannot be woken is replaced, and one that ends without a report stops the run', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'test: { command: npm test }', '.atelier/specs/retry.md': '# Retry' })

  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await $.tool.run(starting(TASKS))
  await engine.settle()

  const first = engine.agent('build orchestrator')?.agentId ?? ''

  // The tests fail, and the orchestrator that built is gone: a new one starts with what came back.
  engine.setExit(1)
  engine.setDeliverable(false)
  await $.agent.report(report(first, 'atelier:orchestrator-build', 'Built.'))
  await engine.settle()

  const orchestrators = engine.agents('atelier:orchestrator-build')
  const second = orchestrators[1]

  expect(orchestrators.length).toBe(2)
  expect(second?.prompt.includes('## Sent back by tests, round 1 of 3\n\n$ npm test\nsuite output\n[exit 1]')).toBe(true)
  expect(second?.prompt.includes('### build (passed)')).toBe(false)
  expect(runOf(engine).log.some(entry => entry.text === 'build orchestrator started (the one before could not be woken)')).toBe(true)

  // An orchestrator that ends with nothing to say leaves its stage with no result: the run stops.
  await $.agent.report(report(second?.agentId ?? '', 'atelier:orchestrator-build', ''))
  await engine.settle()
  expect(engine.prompts.at(-1)?.startsWith('Run ' + runOf(engine).id + ' stopped at build: build ended without a report from its orchestrator.')).toBe(true)
  expect(engine.commands).toEqual(['sh -c npm test'])
})

test('an agent that does not report in time is given up on, and a stage none of whose agents reported stops the run', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, review]\nagent_timeout_minutes: 1', '.atelier/specs/retry.md': '# Retry' })

  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await $.tool.run(starting())
  await engine.settle()

  const [late, ...others] = engine.agents('atelier:reviewer')

  for (const agent of others) {
    await $.agent.report(report(agent.agentId, 'atelier:reviewer', 'Fine.', 'failed'))
  }

  await engine.settle()
  // One is still at work: the stage waits on it, for a minute.
  expect(runOf(engine).phase).toBe('running')
  await engine.settle(210)
  expect(runOf(engine).workers.find(worker => worker.id === late?.agentId)?.status).toBe('failed')
  expect(engine.prompts.at(-1)?.startsWith('Run ' + runOf(engine).id + ' stopped at review: review got no report from its agents.')).toBe(true)
  expect(engine.prompts.at(-1)?.includes('### reviewers:spec (no report)\n\n(no report)')).toBe(true)
})

test('a workflow of design alone ends at design: the lead hands nothing over, and no run starts', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design]\nteams: { critics: { min: 1 } }', '.atelier/specs/retry.md': '# Retry' })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const brief = (await $.command.run(command('on'))).context?.[0] ?? ''

  // The lead designs with its critics, and is told the spec is the result.
  expect(brief.includes('The spec is what this workflow makes: nothing runs after it.')).toBe(true)
  expect(brief.includes('atelier:critic (1 to 3 at once')).toBe(true)
  expect(brief.includes('End. This workflow ends at design: no stage follows it for a run to go through, so you hand nothing over and mcp__atelier__start is refused. The spec, settled with the person, is its result: tell them when it is.')).toBe(true)

  for (const part of ['Contract.', 'Build.', 'Run.', 'Questions.', 'call mcp__atelier__start with']) {
    expect(brief.includes(part)).toBe(false)
  }

  expect((await $.tool.run(START)).deny).toBe('This workflow ends at design: no stage follows it for a run to go through (.atelier/atelier.yml: stages, and the teams that are on). The spec settled with the person is its result, and there is nothing to start.')
  expect(engine.spawned).toEqual([])

  // Each message of the person's says so too.
  const sent = await $.prompt.submit(typed('And now?'))

  expect(sent.context?.at(-1)?.startsWith('atelier is on: you are the design lead, and this workflow ends at design: the spec settled with the person is its result.')).toBe(true)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const rows = (await ui.findAll({ type: 'Text' })).map(row => row.text).join('\n')

  expect(rows.includes('● design ─ ○ done')).toBe(true)
  await ui.unmount()
})

test('the orchestrator sets how many agents a team gets, within its bounds', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'test: { command: npm test }', '.atelier/specs/retry.md': '# Retry' })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run(command('on'))

  // The defaults ask for no critic, and give each build team 1 to 2 agents.
  const starting = $.tool.run({ ...(START as object), tasks: [1, 2, 3].map(n => ({ id: 'T' + n, title: 'Task ' + n, contract: 'c' })) } as never)

  await starting
  await engine.settle()

  const orchestrator = engine.agent('build orchestrator')?.agentId ?? ''

  const first = $.tool.call(call('dispatch', { team: 'testers', agents: 9 }, orchestrator))

  await engine.tick()

  const testers = () => engine.spawned.filter(agent => agent.type === 'atelier:tester')

  expect(testers().map(agent => agent.description.replace(/ \(.*/, ''))).toEqual(['atelier testers-1 on T1, T3', 'atelier testers-2 on T2'])

  // The same call again while they work starts nobody: it waits on the same two.
  const second = $.tool.call(call('dispatch', { team: 'all' }, orchestrator))

  await engine.tick()
  expect(testers().length).toBe(2)
  // The implementers were not at work: that call started them, one agent a task at most.
  expect(engine.spawned.filter(agent => agent.type === 'atelier:implementer').length).toBe(2)

  for (const agent of testers()) {
    await $.agent.report(report(agent.agentId, 'atelier:tester', 'tests written'))
  }

  expect(String((await first).result).includes('testers-1 (T1, T3): completed\ntests written')).toBe(true)

  for (const agent of engine.spawned.filter(item => item.type === 'atelier:implementer')) {
    await $.agent.report(report(agent.agentId, 'atelier:implementer', 'code written'))
  }

  const again = String((await second).result)

  expect(again.includes('testers-2 (T2): completed\ntests written\n(testers-2 was already at work when this call came: no second agent was started.)')).toBe(true)
  expect(again.includes('implementers-1 (T1, T3): completed\ncode written')).toBe(true)

  // Once they have reported, a new dispatch is a new agent; none asked for is the team's min.
  const third = $.tool.call(call('dispatch', { team: 'implementers', agents: 0 }, orchestrator))

  await engine.tick()

  const fresh = engine.spawned.filter(agent => agent.type === 'atelier:implementer').at(-1)

  expect(fresh?.description.replace(/ \(.*/, '')).toBe('atelier implementers-3 on T1, T2, T3')
  expect((await $.tool.call(call('dispatch', { team: 'docs' }, orchestrator))).deny?.includes('teams of your stage: all, implementers, testers.')).toBe(true)
  // Its agent reports, and the call ends with the test.
  await $.agent.report(report(fresh?.agentId ?? '', 'atelier:implementer', 'code written'))
  expect(String((await third).result).includes('implementers-3 (T1, T2, T3): completed')).toBe(true)
})

test('feedback that names one agent more than once wakes it once, and every wait ends with its one report', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'test: { command: npm test }', '.atelier/specs/retry.md': '# Retry' })

  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await $.tool.run({ ...(START as object), tasks: [1, 2, 3].map(n => ({ id: 'T' + n, title: 'Task ' + n, contract: 'c' })) } as never)
  await engine.settle()

  const orch = engine.agent('build orchestrator')?.agentId ?? ''
  const dispatched = $.tool.call(call('dispatch', { team: 'implementers' }, orch))

  await engine.tick()

  const builders = engine.agents('atelier:implementer')

  expect(builders.map(named)).toEqual(['atelier implementers-1 on T1, T3', 'atelier implementers-2 on T2'])

  for (const agent of builders) {
    await $.agent.report(report(agent.agentId, 'atelier:implementer', 'code written'))
  }

  await dispatched

  const impl1 = builders[0]?.agentId ?? ''
  const sideOf = (id: string) => runOf(engine).tasks.find(task => task.id === id)?.sides.implementers
  const roundsOf = (id: string) => runOf(engine).tasks.find(task => task.id === id)?.rounds
  const feedbackLines = () => runOf(engine).log.map(entry => entry.text).filter(line => line.startsWith('feedback to'))

  // Two items whose tasks the same agent holds: it is woken once, each message under its task, and reports once.
  let sent = engine.messages.length
  const fed = $.tool.call(
    call('feedback', { items: [{ team: 'implementers', task_ids: ['T1'], message: 'T1 fails.' }, { team: 'implementers', task_ids: ['T3'], message: 'T3 fails.' }] }, orch),
  )

  await engine.settle(2)
  expect(engine.messages.slice(sent)).toEqual([{ to: impl1, text: 'From the orchestrator:\n\nOn T1:\n\nT1 fails.\n\n---\n\nOn T3:\n\nT3 fails.\n\nFix it, then report again as before.' }])
  expect([sideOf('T1'), sideOf('T3')]).toEqual(['working', 'working'])
  await $.agent.report(report(impl1, 'atelier:implementer', 'fixed both'))
  expect(String((await fed).result)).toBe('### implementers-1 (T1, T3): completed\nfixed both')
  await engine.tick()
  expect([sideOf('T1'), sideOf('T3'), roundsOf('T1'), roundsOf('T3')]).toEqual(['reported', 'reported', 1, 1])
  expect(feedbackLines()).toEqual(['feedback to implementers-1 on T1, T3'])

  // Two calls at once for the same agent: the second message reaches it at work, and both calls end with its one report.
  sent = engine.messages.length

  const first = $.tool.call(call('feedback', { items: [{ team: 'implementers', task_ids: ['T1'], message: 'T1 again.' }] }, orch))
  const second = $.tool.call(call('feedback', { items: [{ team: 'implementers', task_ids: ['T3'], message: 'T3 again.' }] }, orch))

  await engine.settle(2)
  expect(engine.messages.slice(sent).map(message => [message.to, message.text])).toEqual([
    [impl1, 'From the orchestrator, on T1:\n\nT1 again.\n\nFix it, then report again as before.'],
    [impl1, 'From the orchestrator, on T3:\n\nT3 again.\n\nFix it, then report again as before.'],
  ])
  expect([sideOf('T1'), sideOf('T3')]).toEqual(['working', 'working'])
  await $.agent.report(report(impl1, 'atelier:implementer', 'fixed both again'))
  expect(String((await first).result)).toBe('### implementers-1 (T1): completed\nfixed both again')
  expect(String((await second).result)).toBe(
    '### implementers-1 (T3): completed\nfixed both again\n(implementers-1 was already at work when this call came: the message reached it there, and this is the report it ended that work with. Send it again if the report does not answer it.)',
  )
  await engine.tick()
  expect([sideOf('T1'), sideOf('T3'), roundsOf('T1'), roundsOf('T3')]).toEqual(['reported', 'reported', 2, 2])
  expect(feedbackLines().slice(1)).toEqual(['feedback to implementers-1 on T1', 'feedback to implementers-1 on T3, at work'])

  // The run goes on: the orchestrator reports, and the tests run.
  await $.agent.report(report(orch, 'atelier:orchestrator-build', 'Fixed T1 and T3.'))
  await engine.settle()
  expect(engine.commands).toEqual(['sh -c npm test'])
  expect(runOf(engine).passes.find(item => item.stage === 'build')?.verdict).toBe('pass')
})

test('with no config the project is read: each toolchain has its testers and its tests', async ($, on) => {
  const engine = world(on, {
    'backend/Cargo.toml': '[package]\nname = "backend"\n',
    'backend/src/lib.rs': '',
    'web/package.json': JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '^29' } }),
    'web/src/index.js': '',
    '.atelier/specs/retry.md': '# Retry',
  })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  // A session with atelier off does not go through the project.
  expect(engine.registered.map(spec => spec.name)).toEqual(['orchestrator-build', 'critic', 'implementer', 'tester', 'reviewer'])

  const turnedOn = await $.command.run(command('on'))

  expect(turnedOn.text?.includes('Config: read off this project: JavaScript, jest, npm under web/; Rust, cargo under backend/')).toBe(true)
  expect(turnedOn.text?.includes('Tests: cd web && npm test ; cd backend && cargo test')).toBe(true)
  expect(turnedOn.context?.[0]?.includes('one tester team per toolchain (testers-node, testers-rust)')).toBe(true)

  // A tester team of a toolchain works under the testers' instructions, with what its toolchain adds.
  const rust = engine.registered.findLast(spec => spec.name === 'testers-rust')

  expect(String(rust?.prompt).startsWith('You are a tester in a software factory run.')).toBe(true)
  expect(String(rust?.prompt).includes('Its tests run with: cd backend && cargo test.')).toBe(true)
  expect(engine.registered.findLast(spec => spec.name === 'tester')).toBe(engine.registered.find(spec => spec.name === 'tester'))

  const run = (tasks: unknown[]) => $.tool.run({ tool: 'mcp__atelier__start', spec_path: '.atelier/specs/retry.md', tasks } as never)
  const refused = run([{ title: 'Retry', contract: 'retry()', paths: { implementers: ['backend/src/retry.rs'] } }])

  await engine.tick()
  expect((await refused).deny?.includes('Task T1 names no tester team')).toBe(true)

  const starting = run([
    { id: 'T1', title: 'Retry', contract: 'retry()', paths: { implementers: ['backend/src/retry.rs'], 'testers-rust': ['backend/tests/retry.rs'] } },
    { id: 'T2', title: 'Button', contract: 'Button()', paths: { implementers: ['web/src/button.js'], 'testers-node': ['web/src/button.test.js'] } },
  ])

  expect(String((await starting).result).includes('Commands: tests: cd web && npm test ; tests: cd backend && cargo test')).toBe(true)
  await engine.settle()

  const orchestrator = engine.agent('build orchestrator')?.agentId ?? ''

  const dispatched = $.tool.call(call('dispatch', {}, orchestrator))

  await engine.tick()
  expect(engine.agent('testers-rust-1')?.type).toBe('atelier:testers-rust')
  expect(engine.agent('testers-rust-1')?.description.includes('on T1 (')).toBe(true)
  expect(engine.agent('testers-node-1')?.description.includes('on T2 (')).toBe(true)
  expect(engine.agent('implementers-1')?.description.includes('on T1 (')).toBe(true)

  // A test beside the code is its testers', whatever the implementers' globs say.
  const implementer = engine.agent('implementers-1')?.agentId ?? ''

  expect((await $.tool.call(call('Write', { file_path: 'web/src/button.test.js', content: 'x' }, implementer))).deny?.includes('belongs to the testers-node')).toBe(true)
  expect((await $.tool.call(call('Write', { file_path: 'backend/tests/retry.rs', content: 'x' }, implementer))).deny?.includes('belongs to the testers-rust')).toBe(true)

  // Its agents report, and the call ends with their reports.
  for (const agent of engine.spawned.filter(item => item.agentId !== orchestrator)) {
    await $.agent.report(report(agent.agentId, agent.type, 'done'))
  }

  expect(String((await dispatched).result).includes('testers-rust-1 (T1): completed')).toBe(true)

  // The tests stage runs every toolchain's command, one after the other.
  await $.agent.report(report(orchestrator, 'atelier:orchestrator-build', 'Built.'))
  await engine.settle()
  expect(engine.commands).toEqual(['sh -c cd web && npm test', 'sh -c cd backend && cargo test'])

  // /atelier init writes what was read, for the project to change.
  expect((await $.command.run(command('init'))).text).toBe(
    'Wrote .atelier/atelier.yml. Found here: JavaScript, jest, npm under web/ (web/package.json); Rust, cargo under backend/ (backend/Cargo.toml).\n' +
      'Tests: cd web && npm test ; cd backend && cargo test',
  )

  const written = engine.files.get('.atelier/atelier.yml') ?? ''

  expect(written.includes('  testers-rust:')).toBe(true)
  expect(written.includes('    extends: testers')).toBe(true)
  expect(written.includes('      command: "cd backend && cargo test"')).toBe(true)
  expect(parseConfig(written).problems).toEqual([])
})


test('the row of an atelier tool call shows its input in short, and whole in the full view', async ($, on) => {
  world(on)
  // The engine's row, as far as this test goes: the input it was given to draw.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>{JSON.stringify((e.props as { input?: unknown }).input)}</Text>
  })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const contract = '### Contract\n\n' + 'The command returns one sentence. '.repeat(200)
  const row = (tool: string, input: unknown, isExpanded = false) =>
    ({ plugin: 'atelier', component: 'ToolUse', props: { tool_use_id: 't1', tool, input, isRunning: false, isErrored: false, isInterrupted: false, isExpanded } }) as const
  const start = { spec_path: '.atelier/specs/route-why.md', tasks: [{ id: 'T1', title: '/route why', contract, paths: { implementers: ['a.ts'] } }, { title: 'Docs', contract }] }

  for (const surface of ['terminal', 'desktop', 'mobile'] as const) {
    const short = await $.ui.mount({ ...row('mcp__atelier__start', start), surface })

    expect((await short.find({ type: 'Text' }))?.text).toBe('{"spec_path":".atelier/specs/route-why.md","tasks":"T1 /route why; T2 Docs"}')
    await short.unmount()

    const whole = await $.ui.mount({ ...row('mcp__atelier__start', start, true), surface })

    expect((await whole.find({ type: 'Text' }))?.text).toBe(JSON.stringify(start))
    await whole.unmount()
  }

  const fed = await $.ui.mount({ ...row('mcp__atelier__feedback', { items: [{ team: 'testers', task_ids: ['T1', 'T2'], message: 'x'.repeat(300) }] }), surface: 'terminal' })

  expect((await fed.find({ type: 'Text' }))?.text).toBe('{"items":"testers on T1, T2: ' + 'x'.repeat(79) + '…"}')
  await fed.unmount()

  // Another tool's row is left as it is.
  const other = await $.ui.mount({ ...row('Bash', { command: 'y'.repeat(300) }), surface: 'terminal' })

  expect((await other.find({ type: 'Text' }))?.text).toBe(JSON.stringify({ command: 'y'.repeat(300) }))
  await other.unmount()
})

test('a global config applies where the project has no file, and the one chosen follows the repository', async ($, on) => {
  const engine = world(on, {
    'web/package.json': JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '^29' } }),
    'web/src/index.js': '',
    '/home/u/.claude/atelier/default.yml': 'teams: { implementers: { model: sonnet } }',
    '/home/u/.claude/atelier/fast.yml': 'max_rounds: 1\nteams: { testers: { effort: low } }\nnope: 1',
  })
  const run = async (args: string) => (await $.command.run(command(args))).text ?? ''
  const last = (name: string) => engine.registered.findLast(spec => spec.name === name)

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  // default.yml is laid over what the project told: its tests are still the project's.
  const turnedOn = await run('on')

  expect(turnedOn.includes('Config: read off this project: JavaScript, jest, npm under web/, with your global config "default" laid over it (/home/u/.claude/atelier/default.yml)')).toBe(true)
  expect(turnedOn.includes('Tests: cd web && npm test')).toBe(true)
  expect(last('implementer')?.model).toBe('sonnet')
  expect(last('tester')?.effort).toBe('medium')

  const listed = await run('use')

  expect(listed.includes('Global configs in /home/u/.claude/atelier: default, fast.')).toBe(true)
  expect(listed.includes('This repository uses: default.')).toBe(true)
  // A name is a file's name there, and nothing else.
  expect((await run('use ../fast')).includes('name is letters, digits')).toBe(true)
  expect((await run('use slow')).includes('There is no /home/u/.claude/atelier/slow.yml.')).toBe(true)
  expect(engine.stored.size).toBe(0)

  // The one chosen is kept under the repository, which every worktree of it shares.
  const used = await run('use fast')

  expect(used.includes('This repository now uses "fast", in every worktree of it.')).toBe(true)
  expect(used.includes('with your global config "fast" laid over it (/home/u/.claude/atelier/fast.yml)')).toBe(true)
  expect(used.includes('problem: fast.yml: nope is not a key atelier knows')).toBe(true)
  expect(engine.stored.get('use:/proj/.git')).toBe('fast')
  expect(last('tester')?.effort).toBe('low')
  expect(last('implementer')?.model === 'sonnet').toBe(false)

  // With no file in the project, save writes a starter, and the repository uses it.
  expect((await run('save mine')).includes('Wrote /home/u/.claude/atelier/mine.yml, a starter')).toBe(true)
  expect(engine.files.get('/home/u/.claude/atelier/mine.yml')).toBe(GLOBAL_TEMPLATE)
  expect(engine.stored.get('use:/proj/.git')).toBe('mine')
  expect((await run('save mine')).includes('is already there')).toBe(true)
  expect((await run('use')).includes('Global configs in /home/u/.claude/atelier: default, fast, mine.')).toBe(true)

  // A config chosen that is no longer there is said, and the project's own reading stands.
  engine.files.delete('/home/u/.claude/atelier/mine.yml')
  expect((await run('reload')).includes('problem: the global config "mine" chosen for this repository is not at /home/u/.claude/atelier/mine.yml')).toBe(true)

  await run('use default')
  expect(engine.stored.has('use:/proj/.git')).toBe(false)
  expect(last('implementer')?.model).toBe('sonnet')
})

test('a project\'s own file is the whole of its config, and save keeps it as a global one', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': 'teams: { testers: { max: 1 } }',
    '/home/u/.claude/atelier/default.yml': 'teams: { implementers: { model: sonnet } }',
  })
  const run = async (args: string) => (await $.command.run(command(args))).text ?? ''

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const turnedOn = await run('on')

  expect(turnedOn.includes('Config: .atelier/atelier.yml')).toBe(true)
  expect(turnedOn.includes('global config')).toBe(false)
  expect(engine.registered.findLast(spec => spec.name === 'implementer')?.model === 'sonnet').toBe(false)
  expect((await run('use')).includes('This folder has its own .atelier/atelier.yml, which is the whole of its config')).toBe(true)

  // Kept outside the project, what it sets of the person's own is there for a worktree that has no file.
  const saved = await run('save mods')
  const kept = engine.files.get('/home/u/.claude/atelier/mods.yml') ?? ''

  expect(saved.includes('Saved to /home/u/.claude/atelier/mods.yml the models, efforts and agent counts .atelier/atelier.yml sets apart from the defaults.')).toBe(true)
  expect(saved.includes('This repository now uses it, in each worktree that has no .atelier/atelier.yml.')).toBe(true)
  expect(kept.split('\n').filter(line => line !== '' && !line.startsWith('#'))).toEqual(['teams:', '  testers:', '    max: 1'])
  expect(engine.stored.get('use:/proj/.git')).toBe('mods')

  // A file that sets nothing of the kind gives the starter, and never the project's paths or tests.
  engine.files.set('.atelier/atelier.yml', 'test: { command: make check }\nteams: { implementers: { paths: ["app/**"] } }')
  expect((await run('save plain')).includes('a starter with every key commented out, since .atelier/atelier.yml sets no model, effort or agent count apart from the defaults')).toBe(true)
  expect(engine.files.get('/home/u/.claude/atelier/plain.yml')).toBe(GLOBAL_TEMPLATE)
})

test('lead.artifact has the lead publish each design as an artifact, and is the person\'s own', () => {
  expect(DEFAULT_CONFIG.leadArtifact).toBe(false)
  expect(parseConfig('lead: { artifact: true }')).toEqual({ config: { ...DEFAULT_CONFIG, leadArtifact: true }, problems: [] })

  // Anything but true or false keeps what was there, and says so.
  const refused = parseConfig('lead: { artifact: "yes" }', { ...DEFAULT_CONFIG, leadArtifact: true })

  expect(refused.config.leadArtifact).toBe(true)
  expect(refused.problems).toEqual(['lead.artifact must be true or false'])

  // init writes it off, and the file reads back with it on once it is set.
  expect(TEMPLATE.includes('\n  artifact: false        # true: the lead opens an artifact for each design, to work on it with you\n')).toBe(true)

  const turnedOn = parseConfig(TEMPLATE.replace('  artifact: false', '  artifact: true'))

  expect(turnedOn.problems).toEqual([])
  expect(turnedOn.config.leadArtifact).toBe(true)

  // A preference of the person's: save keeps it for every other project.
  const kept = portable(turnedOn.config) ?? ''

  expect(kept.split('\n').filter(line => line !== '' && !line.startsWith('#'))).toEqual(['lead:', '  artifact: true'])
  expect(parseConfig(kept, parseConfig(template()).config).config.leadArtifact).toBe(true)

  // The lead is told only when it is on, after the design and before the contract.
  const brief = leadBrief(turnedOn.config)

  expect(leadBrief(DEFAULT_CONFIG).includes('Artifact.')).toBe(false)
  expect(brief.includes('\n\nArtifact. As soon as the person says what they want, publish the design as an artifact, a page they can open, comment on and share, when this session has a tool that publishes one')).toBe(true)
  expect(brief.includes('With no such tool, say so once and carry on in the conversation.')).toBe(true)
  expect(brief.indexOf('Design.') < brief.indexOf('Artifact.') && brief.indexOf('Artifact.') < brief.indexOf('Contract.')).toBe(true)
})

test('what atelier writes around the person\'s part of a prompt is the prompt itself, cut where the part goes', () => {
  const { config, problems } = parseConfig([
    'lead: { prompt: "Keep every design small." }',
    'orchestrator: { prompt: "Split the work by module." }',
    'stages:',
    '  - design',
    '  - build',
    '  - name: docs',
    '    orchestrator: { prompt: "Have each page read by someone new to it." }',
    '  - tests',
    '  - review',
    'teams:',
    '  critics: { prompt: "Mind the budget." }',
    '  implementers: { prompt: "Use the standard library." }',
    '  testers: { prompt: "Name each test after its behaviour." }',
    '  reviewers: { prompt: "Read the error paths first." }',
    '  perf: { extends: reviewers, prompt: "Read for performance." }',
    '  writers: { stage: docs, description: Write the pages., prompt: "Write the user pages.", paths: ["docs/**"] }',
    '  security: { stage: review, description: Read for security., prompt: "Look for injection." }',
  ].join('\n'))
  const around = promptsAround(config)
  const none = { before: '', after: '', without: '' }

  expect(problems).toEqual([])
  expect(config.teams.map(team => team.name)).toEqual(['critics', 'implementers', 'testers', 'reviewers', 'perf', 'writers', 'security'])
  expect(Object.keys(around.teams)).toEqual(config.teams.map(team => team.name))

  // Every team: the four built-in ones, one that extends a built-in team and two of the project's own.
  for (const team of config.teams) {
    const cut = around.teams[team.name] ?? none

    expect(team.prompt === '').toBe(false)
    expect(cut.before + team.prompt + cut.after).toBe(teamPrompt(team, config))
    expect(cut.without).toBe(teamPrompt({ ...team, prompt: '' }, config))
  }

  // A built-in team's part comes last, under the line that introduces it, which goes with it when it is empty;
  // a team of one's own has its part between its opening and its closing.
  const implementers = around.teams['implementers'] ?? none
  const writers = around.teams['writers'] ?? none

  expect(implementers.before.endsWith('\n\nFrom this project\'s atelier.yml:\n')).toBe(true)
  expect(implementers.after).toBe('')
  expect(implementers.without + '\n\nFrom this project\'s atelier.yml:\n').toBe(implementers.before)
  expect(writers.before.startsWith('You are one of the writers')).toBe(true)
  expect(writers.after.startsWith('\n\nIf the contract is ambiguous')).toBe(true)
  expect(writers.without).toBe(writers.before + writers.after)

  // Each orchestrated stage, the built-in one with the config's orchestrator, one of the project's own with its own.
  const orchestrated = config.stages.filter(stage => stage.mode === 'orchestrated')

  expect(orchestrated.map(stage => stage.name + ': ' + (stage.orchestrator?.prompt ?? ''))).toEqual(['build: Split the work by module.', 'docs: Have each page read by someone new to it.'])
  expect(Object.keys(around.stages)).toEqual(['build', 'docs'])

  for (const stage of orchestrated) {
    const cut = around.stages[stage.name] ?? none

    expect(cut.before + (stage.orchestrator?.prompt ?? '') + cut.after).toBe(orchestratorPrompt(config, stage))
  }

  // The lead's brief.
  expect(around.lead.before + config.leadPrompt + around.lead.after).toBe(leadBrief(config))
  expect(around.lead.without).toBe(leadBrief({ ...config, leadPrompt: '' }))
  expect(JSON.stringify(around).includes('atelier:part')).toBe(false)
})

/** A server that plays editor/server.mjs: it says what it is told to as it starts. */
/** The text of every row of the band. */
const bandText = async ($: Engine): Promise<string> => {
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const rows = (await ui.findAll({ type: 'Text' })).map(row => row.text).join('\n')

  await ui.unmount()

  return rows
}

test('a run in git works in a worktree of its own, its agents and commands there, and is committed there when done', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': 'stages: [design, build, tests]\ntest: { command: npm test }',
    '.atelier/specs/retry.md': '# Retry policy\n\nretry(fn, times) calls fn again.',
    '.atelier/.gitignore': 'runs/\n*.log',
  })
  const repo = engine.setRepo()
  const path = '/proj/.atelier/worktrees/retry'

  engine.setDiff('a'.repeat(40), DIFF)
  // The session's folder has a change of its own; what is under .atelier/ is atelier's, and left out.
  repo.dirty.set('', ' M src/app.ts\n?? .atelier/specs/retry.md\n')
  await $.session.start(SESSION)
  expect(((await $.command.run(command('on'))).context?.[0] ?? '').includes('\nStack. Inside a git repository a run works in a git worktree of its own')).toBe(true)

  const started = String((await $.tool.run(starting(TASKS))).result)

  expect(started.includes('It works in a new layer of the stack, retry: a git worktree at ' + path + ', on the branch atelier/retry, stacked on main. You stay in this folder.')).toBe(true)
  expect(started.includes('This folder has 1 uncommitted change (outside .atelier/) that the new worktree does not have: it starts from the last commit of main.')).toBe(true)
  expect(engine.gits.includes('worktree add -b atelier/retry ' + path + ' main')).toBe(true)
  // The worktrees atelier makes are no part of the project's history, as nothing under .atelier/ is but its config:
  // the person's own lines stay, the three lines come after them, and none names the worktrees' folder.
  expect(engine.files.get(IGNORE)).toBe('runs/\n*.log\n*\n!.gitignore\n!*.yml\n')
  // The board's Changes are read in the worktree, and kept with the run's records.
  expect(engine.snapshots).toEqual([path])
  await engine.settle()
  expect([runOf(engine).layer, runOf(engine).cwd, runOf(engine).branch]).toEqual(['retry', path, 'atelier/retry'])

  const id = runOf(engine).id
  const orchestrator = engine.agent('build orchestrator')
  const orch = orchestrator?.agentId ?? ''

  expect(orchestrator?.cwd).toBe(path)
  expect(orchestrator?.prompt.includes('You work in ' + path + ', a git worktree on the branch atelier/retry: every path of the tasks is relative to that folder, and you write nothing outside it. Do not commit, switch branch, push or rebase')).toBe(true)
  // The spec is not in the worktree: its path is given whole.
  expect(orchestrator?.prompt.includes('/proj/.atelier/specs/retry.md')).toBe(true)

  const dispatched = $.tool.call(call('dispatch', {}, orch))

  await engine.settle(2)

  const [impl1] = engine.agents('atelier:implementer').map(agent => agent.agentId)

  expect(engine.spawned.length).toBe(5)
  expect(engine.spawned.every(agent => agent.cwd === path)).toBe(true)
  expect(engine.agent('implementers-1')?.prompt.includes('You work in ' + path)).toBe(true)

  // Paths are judged in the worktree: nothing is written outside it, whatever the team; inside, each team writes its own files.
  expect((await $.tool.call(call('Write', { file_path: '/proj/src/retry.ts', content: 'x' }, impl1))).deny).toBe(
    'atelier: /proj/src/retry.ts is outside ' + path + ', the worktree this run works in. Write there alone: every path of your tasks is relative to that folder.',
  )
  expect((await $.tool.call(call('Edit', { file_path: '/proj/README.md' }, orch))).deny?.includes('is outside ' + path)).toBe(true)
  expect((await $.tool.call(call('Write', { file_path: path + '/tests/retry.test.ts', content: 'x' }, impl1))).deny?.includes('tests/retry.test.ts belongs to the testers')).toBe(true)
  expect((await $.tool.call(call('Write', { file_path: path + '/.atelier/runs/x.md', content: 'x' }, impl1))).deny?.includes('records')).toBe(true)
  expect((await $.tool.call(call('Write', { file_path: path + '/src/retry.ts', content: 'x' }, impl1))).deny).toBe(undefined)
  expect((await $.tool.call(call('Write', { file_path: 'src/retry.ts', content: 'x' }, impl1))).deny).toBe(undefined)
  // The lead is no agent of the run, and stays in the session's folder.
  expect((await $.tool.call(call('Write', { file_path: '/proj/notes.md', content: 'x' }))).deny).toBe(undefined)

  for (const agent of engine.spawned.filter(agent => agent.agentId !== orch)) {
    await $.agent.report(report(agent.agentId, agent.type, 'done'))
  }

  await dispatched
  // The band and the board say where the run works.
  expect((await bandText($)).includes(' · ⎇ atelier/retry')).toBe(true)
  expect(engine.files.get('.atelier/runs/board.html')?.includes(' &middot; layer <b>retry</b> on the branch <b>atelier/retry</b>')).toBe(true)
  expect(engine.files.get('.atelier/runs/board.html')?.includes('<h2>Stack</h2>')).toBe(true)

  // The tests run in the worktree; then the run is done, and its work is committed there under the spec's title.
  repo.dirty.set(path, ' M src/retry.ts\n?? tests/retry.test.ts\n')
  await $.agent.report(report(orch, 'atelier:orchestrator-build', 'Built T1 and T2.'))
  await engine.settle()
  expect(engine.commands).toEqual(['sh -c npm test'])
  expect(engine.cwds).toEqual([path])
  expect(runOf(engine).phase).toBe('done')
  expect(engine.gits.filter(line => /: (add|diff|commit)/.test(line))).toEqual([
    path + ': add -A -- :/ :(exclude).atelier/runs',
    path + ': diff --cached --quiet',
    path + ': commit -m Retry policy -m Made by atelier run ' + id + '.',
  ])
  expect(repo.branches.get('atelier/retry')).toBe(sha(1))
  expect(engine.prompts.at(-1)?.includes(
    '\n\nLayer retry: the branch atelier/retry, in ' + path + ', stacked on main. atelier committed the run\'s work there as 0000001 (Retry policy). Push the branch or open a pull request only when the person asks. To fix this layer, start a run with layer set to retry.\n\n',
  )).toBe(true)

  // The status lists the stack, and a base that moved is a rebase to do.
  repo.behind.set('atelier/retry..main', 2)

  const status = String((await $.tool.call(call('status'))).result)

  expect(status.includes('Stack, the bottom first:\n  retry: branch atelier/retry, on main, last commit 0000001, in ' + path + '; main has 2 commits it has not: it needs a rebase')).toBe(true)
  expect(status.includes('Run ' + id + ' (.atelier/specs/retry.md), in layer retry on the branch atelier/retry: done')).toBe(true)
  expect((await $.command.run(command('status'))).text?.includes('Stack, the bottom first:')).toBe(true)
})

test('a run stacks on the layer made last, on the one named, on the session\'s branch, or works in a layer again', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': 'stages: [design, build]',
    '.atelier/specs/retry.md': '# Retry',
    '.atelier/specs/backoff.md': '# Backoff',
  })
  const repo = engine.setRepo()
  const at = (name: string) => '/proj/.atelier/worktrees/' + name
  const start = async (spec: string, input: Record<string, unknown> = {}) =>
    $.tool.run({ tool: 'mcp__atelier__start', spec_path: '.atelier/specs/' + spec + '.md', tasks: TASKS, ...input } as never)
  const end = async () => {
    await engine.settle()
    await $.agent.report(report(engine.agents('atelier:orchestrator-build').at(-1)?.agentId ?? '', 'atelier:orchestrator-build', 'Built.'))
    await engine.settle()
    expect(runOf(engine).phase).toBe('done')
  }

  await $.session.start(SESSION)
  await $.command.run(command('on'))

  // On and layer go apart, and name a layer the stack has.
  expect((await start('retry', { on: 'base', layer: 'retry' })).deny).toBe('on and layer go apart: on stacks a new layer on another one, layer works in an existing layer again. Give one of them.')
  expect((await start('retry', { on: 'nope' })).deny).toBe('There is no layer "nope" to stack on (it has none yet); on: base stacks the run on the session\'s own branch.')
  expect((await start('retry', { layer: 'retry' })).deny).toBe('There is no layer "retry" in this session\'s stack (it has none yet).')

  // The first layer is on the session's branch.
  expect(String((await start('retry')).result).includes('stacked on main.')).toBe(true)
  await end()

  // The next one is on the layer made last; what that one has uncommitted is not in it.
  repo.dirty.set(at('retry'), '?? notes.txt\n')

  const second = String((await start('backoff')).result)

  expect(second.includes('It works in a new layer of the stack, backoff: a git worktree at ' + at('backoff') + ', on the branch atelier/backoff, stacked on layer retry (atelier/retry).')).toBe(true)
  expect(second.includes('Layer retry has 1 uncommitted change in its worktree that the new layer does not have: it starts from the last commit of atelier/retry.')).toBe(true)
  expect(engine.gits.includes('worktree add -b atelier/backoff ' + at('backoff') + ' atelier/retry')).toBe(true)
  await end()

  // on: base, on the session's branch, under a name made unique.
  expect(String((await start('retry', { on: 'base' })).result).includes('new layer of the stack, retry-2: a git worktree at ' + at('retry-2') + ', on the branch atelier/retry-2, stacked on main.')).toBe(true)
  await end()

  // on a layer named, not the last one.
  expect(String((await start('backoff', { on: 'retry' })).result).includes('backoff-2: a git worktree at ' + at('backoff-2') + ', on the branch atelier/backoff-2, stacked on layer retry (atelier/retry).')).toBe(true)
  await end()
  expect((await start('retry', { on: 'nope' })).deny?.includes('(its layers: retry, backoff, retry-2, backoff-2)')).toBe(true)

  // layer: the run works in that layer again, and no worktree is made.
  const adds = engine.gits.filter(line => line.startsWith('worktree add')).length
  const again = String((await start('retry', { layer: 'retry' })).result)

  expect(again.includes('It works in layer retry again: its worktree at ' + at('retry') + ', on the branch atelier/retry.')).toBe(true)
  expect(again.includes('Its worktree has 1 uncommitted change: the run works over what is there, and the commit at its end takes it in too.')).toBe(true)
  expect(engine.gits.filter(line => line.startsWith('worktree add')).length).toBe(adds)
  await end()
  expect([runOf(engine).layer, runOf(engine).cwd]).toEqual(['retry', at('retry')])
  expect(repo.commits.at(-1)?.folder).toBe(at('retry'))

  const status = String((await $.tool.call(call('status'))).result)

  expect(status.includes('  retry: branch atelier/retry, on main, last commit 0000001, in ' + at('retry'))).toBe(true)
  expect(status.includes('  backoff: branch atelier/backoff, on layer retry (atelier/retry), no commit yet')).toBe(true)
})

test('the person\'s hooks make and set up the worktree with the ATELIER_ variables, and one that fails refuses the start', async ($, on) => {
  const create = 'wt switch --create "$ATELIER_BRANCH" --base "$ATELIER_BASE" --no-cd --yes'
  const engine = world(on, {
    '.atelier/atelier.yml': ['stages: [design, build]', 'worktree:', '  create: ' + JSON.stringify(create), '  setup: npm ci', '  timeout_seconds: 120'].join('\n'),
    '.atelier/specs/retry.md': '# Retry',
  })
  const repo = engine.setRepo('trunk')

  await $.session.start(SESSION)
  await $.command.run(command('on'))

  // The create command fails: no worktree, no layer.
  engine.setHookExit(create, 1)

  const failed = (await $.tool.run(starting(TASKS))).deny ?? ''

  expect(failed).toBe('worktree.create failed, and no worktree was made for the run (exit 1). What it printed:\nhook failed here')
  expect(engine.hooks).toEqual([
    {
      command: create,
      cwd: '/proj',
      env: { ATELIER_LAYER: 'retry', ATELIER_BRANCH: 'atelier/retry', ATELIER_BASE: 'trunk', ATELIER_WORKTREE: '/proj/.atelier/worktrees/retry', ATELIER_RUN: expect.stringMatching(/^retry-/), ATELIER_ROOT: '/proj' },
    },
  ])

  // It makes the worktree, and the setup fails there: the start is refused, the worktree left to the person.
  engine.setHookExit(create, 0)
  engine.setHookExit('npm ci', 1)
  expect((await $.tool.run(starting(TASKS))).deny).toBe(
    'worktree.setup failed in /wt/retry, so the run did not start and no layer was added to the stack. The worktree is left there, on the branch atelier/retry, for the person to look at; git worktree remove --force /wt/retry and git branch -D atelier/retry take it away (exit 1). What it printed:\nhook failed here',
  )
  expect(engine.hooks.at(-1)?.cwd).toBe('/wt/retry')
  expect(engine.hooks.at(-1)?.env.ATELIER_WORKTREE).toBe('/wt/retry')

  // The name is free again only with a number: the branch is there.
  engine.setHookExit('npm ci', 0)
  expect(String((await $.tool.run(starting(TASKS))).result).includes('retry-2: a git worktree at /wt/retry-2, on the branch atelier/retry-2, stacked on trunk.')).toBe(true)
  expect(engine.hooks.slice(-2).map(hook => [hook.command, hook.cwd, hook.env.ATELIER_LAYER, hook.env.ATELIER_WORKTREE])).toEqual([
    [create, '/proj', 'retry-2', '/proj/.atelier/worktrees/retry-2'],
    ['npm ci', '/wt/retry-2', 'retry-2', '/wt/retry-2'],
  ])
  await engine.settle()
  expect(runOf(engine).cwd).toBe('/wt/retry-2')
  // A worktree a command makes is its own: atelier writes no line for it, nor runs git worktree add.
  expect(engine.files.get(IGNORE)).toBe(KEPT_OUT)
  expect(engine.gits.some(line => line.startsWith('worktree add'))).toBe(false)
  expect(repo.worktrees.map(tree => tree.path)).toEqual(['/wt/retry', '/wt/retry-2'])
})

test('the commit at the end: nothing to commit, a commit that fails, and a stopped run that commits nothing', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]', '.atelier/specs/retry.md': 'No heading here.' })
  const repo = engine.setRepo()
  const path = '/proj/.atelier/worktrees/retry'
  const built = async () => {
    await engine.settle()
    await $.agent.report(report(engine.agents('atelier:orchestrator-build').at(-1)?.agentId ?? '', 'atelier:orchestrator-build', 'Built.'))
    await engine.settle()
  }

  await $.session.start(SESSION)
  await $.command.run(command('on'))

  // Nothing changed in the worktree: no commit.
  await $.tool.run(starting(TASKS))
  await built()
  expect(engine.prompts.at(-1)?.includes('There was nothing to commit: the run left no change in the worktree.')).toBe(true)
  expect(engine.gits.some(line => line.includes(': commit'))).toBe(false)

  // git refuses the commit: the work stays, and git's words reach the lead.
  repo.dirty.set(path, ' M src/retry.ts\n')
  repo.commitExit = 128
  await $.tool.run(starting(TASKS, { layer: 'retry' }))
  await built()
  expect(engine.prompts.at(-1)?.includes('The commit failed, so the work is left uncommitted in the worktree, where nothing is lost; what git said is below.')).toBe(true)
  expect(engine.prompts.at(-1)?.includes('git commit (exit 128). What it printed:\nAuthor identity unknown')).toBe(true)
  // With no heading in the spec, the commit is named after the layer.
  expect(engine.gits.at(-1)).toBe(path + ': commit -m retry -m Made by atelier run ' + runOf(engine).id + '.')

  // A run stopped commits nothing.
  repo.commitExit = 0

  const commands = engine.gits.length

  await $.tool.run(starting(TASKS, { layer: 'retry' }))
  await engine.settle()
  await $.command.run(command('stop'))
  await engine.settle()
  expect(engine.prompts.at(-1)?.includes('Layer retry: the branch atelier/retry, in ' + path + ', stacked on main. The run stopped, so atelier committed nothing: its work is left uncommitted in the worktree.')).toBe(true)
  expect(engine.gits.slice(commands).some(line => / (add|commit) /.test(line))).toBe(false)
  expect(repo.commits).toEqual([])
})

test('a run\'s records are written in the session\'s folder whatever loop raised the hook, and its commit never carries .atelier/runs', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': 'stages: [design, build]\nworktree: { dir: ../trees }',
    '.atelier/specs/retry.md': '# Retry policy',
  })
  const repo = engine.setRepo()
  const path = '/trees/retry'

  // The world resolves what a hook raised for an agent names relatively in that agent's folder, as the engine does.
  expect(HERE).not.toBe('')
  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await $.tool.run(starting(TASKS))
  await engine.settle()

  const id = runOf(engine).id
  const orch = engine.agent('build orchestrator')?.agentId ?? ''
  const dispatched = $.tool.call(call('dispatch', {}, orch))

  await engine.settle(2)
  expect(engine.spawned.length).toBeGreaterThan(1)
  expect(engine.spawned.every(agent => agent.cwd === path)).toBe(true)

  for (const agent of engine.spawned.filter(item => item.agentId !== orch)) {
    await $.agent.report(report(agent.agentId, agent.type, 'notes of ' + agent.agentId))
  }

  await dispatched
  // The work in the worktree; a spec of the project's beside it; and a record something else left there.
  engine.files.set(path + '/src/retry.ts', 'export const retry = () => 1\n')
  engine.files.set(path + '/.atelier/specs/next.md', '# Next\n')
  engine.files.set(path + '/.atelier/runs/' + id + '/messages/stray.md', 'stray')
  repo.dirty.set(path, ' M src/retry.ts\n?? .atelier/\n')
  await $.agent.report(report(orch, 'atelier:orchestrator-build', 'Built T1 and T2.'))
  await engine.settle()
  expect(runOf(engine).phase).toBe('done')

  // Each agent's report is a record of the session's folder, and the board shows it from there.
  const names = [...engine.files.keys()]

  expect(names.filter(name => name.startsWith('.atelier/runs/' + id + '/messages/') && name.endsWith('-report.md')).length).toBe(engine.spawned.length)
  expect(names.includes('.atelier/runs/' + id + '/report.md')).toBe(true)
  expect(names.includes('.atelier/runs/' + id + '/state.json')).toBe(true)
  expect(engine.files.get('.atelier/runs/board.html')?.includes('notes of ' + (engine.agent('implementers-1')?.agentId ?? '?'))).toBe(true)
  // Nothing of the run's is in the worktree: what is there under .atelier/ is what the test put.
  expect(names.filter(name => name.startsWith(path + '/.atelier/'))).toEqual([path + '/.atelier/specs/next.md', path + '/.atelier/runs/' + id + '/messages/stray.md'])
  // The commit takes the work and the rest of .atelier/, never a record; its title is the spec's, read in the session's folder.
  expect(engine.gits.filter(line => line.startsWith(path + ': add'))).toEqual([path + ': add -A -- :/ :(exclude).atelier/runs'])
  expect(repo.commits).toEqual([{ folder: path, message: ['Retry policy', 'Made by atelier run ' + id + '.'], files: ['.atelier/specs/next.md', 'src/retry.ts'] }])
})

test('/atelier drop removes a layer\'s worktree and keeps its branch, and refuses while it is in use', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': 'stages: [design, build]\nworktree: { teardown: make clean }',
    '.atelier/specs/retry.md': '# Retry',
    '.atelier/specs/backoff.md': '# Backoff',
  })
  const repo = engine.setRepo()
  const at = (name: string) => '/proj/.atelier/worktrees/' + name
  const drop = async (args: string) => (await $.command.run(command('drop ' + args))).text ?? ''

  await $.session.start(SESSION)
  await $.command.run(command('on'))
  expect(await drop('retry')).toBe('There is no layer "retry". This session\'s stack has no layer.')
  await $.tool.run(starting(TASKS))
  await engine.settle()
  await $.agent.report(report(engine.agent('build orchestrator')?.agentId ?? '', 'atelier:orchestrator-build', 'Built.'))
  await engine.settle()
  await $.tool.run({ tool: 'mcp__atelier__start', spec_path: '.atelier/specs/backoff.md', tasks: TASKS } as never)
  await engine.settle()

  const id = runOf(engine).id

  // A run under way in it, or a layer stacked on it, keeps it.
  expect(await drop('backoff')).toBe('Run ' + id + ' is under way in layer backoff: nothing was removed. /atelier stop backoff stops it first.')
  await $.command.run(command('stop'))
  await engine.settle()
  expect(await drop('retry')).toBe('Layer retry has backoff stacked on it: nothing was removed. Drop that layer first.')
  expect(await drop('')).toBe('Usage: /atelier drop <layer> [force]. The layers of this session\'s stack: retry, backoff.')

  // What is uncommitted there is kept, unless force.
  repo.dirty.set(at('backoff'), ' M src/backoff.ts\n')
  expect(await drop('backoff')).toBe('The worktree of layer backoff at ' + at('backoff') + ' has 1 uncommitted change: nothing was removed. Commit what is to keep there, or /atelier drop backoff force removes the worktree as it is.')

  // A teardown that fails keeps it too, unless force.
  repo.dirty.delete(at('backoff'))
  engine.setHookExit('make clean', 2)
  expect((await drop('backoff')).startsWith('worktree.teardown failed in ' + at('backoff') + ', so the worktree was not removed; /atelier drop backoff force removes it anyway (exit 2).')).toBe(true)
  expect(engine.hooks.at(-1)).toEqual({
    command: 'make clean',
    cwd: at('backoff'),
    env: { ATELIER_LAYER: 'backoff', ATELIER_BRANCH: 'atelier/backoff', ATELIER_BASE: 'atelier/retry', ATELIER_WORKTREE: at('backoff'), ATELIER_RUN: id, ATELIER_ROOT: '/proj' },
  })
  repo.dirty.set(at('backoff'), ' M src/backoff.ts\n')
  expect(await drop('backoff force')).toBe('Layer backoff is dropped: its worktree at ' + at('backoff') + ' is removed, and its branch atelier/backoff is kept.')
  expect(engine.gits.at(-1)).toBe('worktree remove --force ' + at('backoff'))
  expect(repo.branches.has('atelier/backoff')).toBe(true)

  // A worktree removed by hand: the layer goes out of the stack, git forgets it.
  engine.setHookExit('make clean', 0)
  repo.worktrees = []
  expect(await drop('retry')).toBe('The worktree of layer retry at ' + at('retry') + ' was already gone: the layer is out of the stack, and its branch atelier/retry is kept.')
  expect(engine.gits.at(-1)).toBe('worktree prune')
  expect(String((await $.tool.call(call('status'))).result).includes('Stack, the bottom first')).toBe(false)
  expect((await $.command.run(command('nope'))).text?.includes('  drop    drop <layer> removes the worktree of a layer of the stack')).toBe(true)
})

test('git ignores the junk a run leaves in its layer through a block of info/exclude, which keeps the person\'s lines and is never written twice', async ($, on) => {
  const own = '# the person\'s own\n*.local\n'
  const engine = world(on, {
    '.atelier/atelier.yml': 'stages: [design, build]\nworktree: { ignore: ["*.log", "__pycache__/"] }',
    '.atelier/specs/retry.md': '# Retry',
    '.git/info/exclude': own,
  })
  const path = '/proj/.atelier/worktrees/retry'
  const asked = 'rev-parse --path-format=absolute --git-path info/exclude'
  const block = (...more: string[]) =>
    ['# >>> atelier: kept out of the layers\' commits; rewritten by atelier >>>', ...JUNK, ...more, '# <<< atelier <<<'].join('\n') + '\n'
  const built = async () => {
    await engine.settle()
    await $.agent.report(report(engine.agents('atelier:orchestrator-build').at(-1)?.agentId ?? '', 'atelier:orchestrator-build', 'Built.'))
    await engine.settle()
    expect(runOf(engine).phase).toBe('done')
  }

  engine.setRepo()
  await $.session.start(SESSION)
  await $.command.run(command('on'))

  // Written as the layer is made, after the person's lines: the junk, then what ignore adds, each once.
  await $.tool.run(starting(TASKS))
  expect(engine.files.get('.git/info/exclude')).toBe(own + block('*.log'))
  expect(engine.gits.indexOf(asked)).toBeLessThan(engine.gits.findIndex(line => line.startsWith('worktree add')))

  // Brought up to date in the worktree before the commit at the run's end.
  await built()
  expect(engine.gits.lastIndexOf(path + ': ' + asked)).toBeLessThan(engine.gits.indexOf(path + ': add -A -- :/ :(exclude).atelier/runs'))
  expect(engine.files.get('.git/info/exclude')).toBe(own + block('*.log'))

  // The person adds a line; a run in the layer again, under a list that changed: the block is rewritten in its place, the rest kept.
  engine.files.set('.git/info/exclude', engine.files.get('.git/info/exclude') + '*.bak\n')
  engine.files.set('.atelier/atelier.yml', 'stages: [design, build]\nworktree: { ignore: ["*.log", coverage/] }')
  await $.tool.run(starting(TASKS, { layer: 'retry' }))
  await built()
  expect(engine.files.get('.git/info/exclude')).toBe(own + block('*.log', 'coverage/') + '*.bak\n')

  // A drop brings it up to date too, before it looks for uncommitted changes.
  const before = engine.gits.length

  expect((await $.command.run(command('drop retry'))).text).toBe('Layer retry is dropped: its worktree at ' + path + ' is removed, and its branch atelier/retry is kept.')
  expect(engine.gits.slice(before).filter(line => line.startsWith(path + ': ')).slice(0, 2)).toEqual([path + ': ' + asked, path + ': status --porcelain'])
  expect(engine.files.get('.git/info/exclude')?.split('# <<< atelier <<<').length).toBe(2)
})

/** A .atelier/.gitignore as atelier finds it (null: there is none), and as it leaves it. */
const IGNORES: readonly (readonly [what: string, before: string | null, after: string])[] = [
  ['none there is written, the three lines', null, KEPT_OUT],
  ['an empty one is given the three lines', '', KEPT_OUT],
  ['an older one keeps its lines, the three after them', 'runs/\nworktrees/\n', 'runs/\nworktrees/\n*\n!.gitignore\n!*.yml\n'],
  ['one that does not end with a newline is given one first', 'runs/\n*.log', 'runs/\n*.log\n*\n!.gitignore\n!*.yml\n'],
  // A !*.yml above the * would be overridden by it: the three lines go in whole, and in order.
  ['one that holds !*.yml and no * line is given the three lines whole', '# mine\n!*.yml\n', '# mine\n!*.yml\n*\n!.gitignore\n!*.yml\n'],
  // A star in a line is not the * line: a folder's content, a negation, a comment, the specs' own rule.
  ['one whose lines hold a star and are none of them * is given the three lines', 'runs/\nbuild/*\n!*\n# *\n!specs/**\n', 'runs/\nbuild/*\n!*\n# *\n!specs/**\n*\n!.gitignore\n!*.yml\n'],
  ['one with a * line is left as it is, the rules that version the specs with it', '*\n!.gitignore\n!*.yml\n!specs/\n!specs/**\n', '*\n!.gitignore\n!*.yml\n!specs/\n!specs/**\n'],
  ['one that is a * line alone is left as it is', '*\n', '*\n'],
  ['one whose * line has spaces around it, after other lines, is left as it is', 'runs/\n  * \n!specs/', 'runs/\n  * \n!specs/'],
]

/** A run starts, and nothing refuses it. */
const begun = async ($: Engine): Promise<void> => {
  expect((await $.tool.run(starting(TASKS))).deny).toBe(undefined)
}

/** The four places that bring .atelier/.gitignore up to date, each with how it is reached (null: by the board's first write). */
const IGNORING: readonly { where: string; isRepo: boolean; go: (($: Engine) => Promise<void>) | null }[] = [
  // Once per load of the mod, as the board is first written.
  { where: 'a publish', isRepo: false, go: null },
  {
    where: '/atelier init',
    isRepo: false,
    go: async $ => {
      await $.command.run(command('init'))
    },
  },
  // Outside git no layer is placed: the start of the run alone.
  { where: 'the start of a run', isRepo: false, go: begun },
  // In a repository the layer is placed, then the run starts: the second finds what the first left.
  { where: 'the placing of a layer', isRepo: true, go: begun },
]

for (const place of IGNORING) {
  for (const [what, before, after] of IGNORES) {
    test('.atelier/.gitignore at ' + place.where + ': ' + what, async ($, on) => {
      const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]', '.atelier/specs/retry.md': '# Retry' })
      const put = (): void => {
        if (before === null) {
          engine.files.delete(IGNORE)
        } else {
          engine.files.set(IGNORE, before)
        }
      }

      if (place.isRepo) {
        engine.setRepo()
      }

      // The publish is the first to look, as the board is first written: the file is as it is before the session starts.
      put()
      await $.session.start(SESSION)
      await $.command.run(command('on'))
      await engine.tick()

      if (place.go !== null) {
        // The publish had its turn, the one it has per load of the mod: the file is put back, and the place alone sees to it.
        put()
        engine.writes.length = 0
        await place.go($)
      }

      const writes = engine.writes.filter(write => write.path === IGNORE)

      expect(engine.files.get(IGNORE)).toBe(after)
      // Left alone, it is not written at all; else it is written once, whole, with no line for runs/ or the worktrees.
      expect(writes.map(write => write.text)).toEqual(after === before ? [] : [after])
      expect(engine.gits.some(line => line.startsWith('worktree add'))).toBe(place.isRepo)

      // The placing of a layer writes it before git is asked for the worktree; the start of its run comes after.
      if (place.isRepo && writes.length > 0) {
        expect(writes[0]?.gits).toBeLessThan(engine.gits.findIndex(line => line.startsWith('worktree add')) + 1)
      }

      // Where there was none it is written only if there is still none.
      if (before === null) {
        expect(writes[0]?.ifVersion).toBe(0)
      }
    })
  }
}

test('.atelier/.gitignore, once it holds the three lines, is written by no place again', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]', '.atelier/specs/retry.md': '# Retry' })
  const written = (): string[] => engine.writes.filter(write => write.path === IGNORE).map(write => write.text)

  engine.setRepo()
  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await engine.tick()
  // There was none: the publish wrote it.
  expect(written()).toEqual([KEPT_OUT])

  // An init, then a layer and its run: each finds its own lines, and writes nothing.
  await $.command.run(command('init'))
  await $.command.run(command('init'))
  await begun($)
  await engine.settle()
  expect(written()).toEqual([KEPT_OUT])
  expect(engine.files.get(IGNORE)).toBe(KEPT_OUT)

  // An older file is appended to once, and what that left is not appended to again.
  engine.files.set(IGNORE, 'runs/\nworktrees/\n')
  await $.command.run(command('init'))
  await $.command.run(command('init'))
  expect(written()).toEqual([KEPT_OUT, 'runs/\nworktrees/\n*\n!.gitignore\n!*.yml\n'])
  expect(engine.files.get(IGNORE)).toBe('runs/\nworktrees/\n*\n!.gitignore\n!*.yml\n')
})

test('/atelier init and /atelier init force both bring .atelier/.gitignore up to date, whether or not they write the config', async ($, on) => {
  const engine = world(on)
  const own = '*\n!.gitignore\n!*.yml\n!specs/\n!specs/**\n'

  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await engine.tick()

  // No config yet: init writes it, and an older .gitignore is given the three lines.
  engine.files.set(IGNORE, 'runs/\n')
  expect((await $.command.run(command('init'))).text?.startsWith('Wrote .atelier/atelier.yml.')).toBe(true)
  expect(engine.files.get(IGNORE)).toBe('runs/\n*\n!.gitignore\n!*.yml\n')
  expect(engine.files.has('.atelier/atelier.yml')).toBe(true)

  // The config is there, and left as it is: the .gitignore is brought up to date all the same, or written where there is none.
  engine.files.set(IGNORE, 'runs/\nworktrees/\n')
  expect((await $.command.run(command('init'))).text?.includes('already there')).toBe(true)
  expect(engine.files.get(IGNORE)).toBe('runs/\nworktrees/\n*\n!.gitignore\n!*.yml\n')
  engine.files.delete(IGNORE)
  expect((await $.command.run(command('init'))).text?.includes('already there')).toBe(true)
  expect(engine.files.get(IGNORE)).toBe(KEPT_OUT)

  // init force writes the config again, and does the same: an empty file, none, an older one.
  engine.files.set(IGNORE, '')
  expect((await $.command.run(command('init force'))).text?.startsWith('Wrote .atelier/atelier.yml.')).toBe(true)
  expect(engine.files.get(IGNORE)).toBe(KEPT_OUT)
  engine.files.delete(IGNORE)
  await $.command.run(command('init force'))
  expect(engine.files.get(IGNORE)).toBe(KEPT_OUT)
  engine.files.set(IGNORE, 'runs/\n*.log')
  await $.command.run(command('init force'))
  expect(engine.files.get(IGNORE)).toBe('runs/\n*.log\n*\n!.gitignore\n!*.yml\n')

  // A file with a * line is the person's: neither writes it.
  engine.files.set(IGNORE, own)
  engine.writes.length = 0
  await $.command.run(command('init'))
  await $.command.run(command('init force'))
  expect(engine.files.get(IGNORE)).toBe(own)
  expect(engine.writes.some(write => write.path === IGNORE)).toBe(false)
})

test('.atelier/.gitignore is written whole only while there is still none: one that appears meanwhile is left as it is', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]', '.atelier/specs/retry.md': '# Retry' })
  const own = '*\n!.gitignore\n!*.yml\n!specs/\n!specs/**\n'

  // The publish finds none, and the person's own is there before it writes.
  engine.late.set(IGNORE, own)
  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await engine.tick()
  expect(engine.files.get(IGNORE)).toBe(own)

  // The same at /atelier init, and at the start of a run.
  engine.files.delete(IGNORE)
  engine.late.set(IGNORE, '*\n')
  await $.command.run(command('init'))
  expect(engine.files.get(IGNORE)).toBe('*\n')
  engine.files.delete(IGNORE)
  engine.late.set(IGNORE, own)
  await begun($)
  expect(engine.files.get(IGNORE)).toBe(own)
  // Each of the three looked for the file before it wrote.
  expect(engine.late.size).toBe(0)
})

for (const isRepo of [false, true]) {
  test('a write of .atelier/.gitignore that fails stops neither the board nor a run ' + (isRepo ? 'and its layer in a repository' : 'outside git') + ', and fails /atelier init', async ($, on) => {
    const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]', '.atelier/specs/retry.md': '# Retry' })
    const tries = (): number => engine.writes.filter(write => write.path === IGNORE).length

    if (isRepo) {
      engine.setRepo()
    }

    engine.locked.add(IGNORE)
    await $.session.start(SESSION)
    await $.command.run(command('on'))
    await engine.tick()
    // The publish tried, and the board is written all the same.
    expect(tries()).toBe(1)
    expect(engine.files.has(IGNORE)).toBe(false)
    expect(engine.files.get('.atelier/runs/board.html')?.includes('<title>atelier')).toBe(true)

    // That try was the one of this load of the mod, failed or not: the publishes that follow do not try again.
    for (const subject of ['Retry policy', 'Backoff', '']) {
      const boards = engine.writes.filter(write => write.path.startsWith('.atelier/runs/')).length

      await $.command.run(command(('focus ' + subject).trim()))
      await engine.tick()
      expect(engine.writes.filter(write => write.path.startsWith('.atelier/runs/')).length).toBeGreaterThan(boards)
    }

    expect(tries()).toBe(1)
    expect(engine.files.has(IGNORE)).toBe(false)

    // The start of a run, and in a repository the placing of its layer: an older file that cannot be appended to refuses nothing.
    const before = tries()

    engine.files.set(IGNORE, 'runs/\n')

    const started = await $.tool.run(starting(TASKS))

    expect(started.deny).toBe(undefined)
    expect(String(started.result).includes('It works in a new layer of the stack, retry')).toBe(isRepo)
    // One try at the start of the run, and one before it where a layer is placed.
    expect(tries()).toBe(before + (isRepo ? 2 : 1))
    expect(engine.files.get(IGNORE)).toBe('runs/\n')
    await engine.settle()
    expect(runOf(engine).specPath).toBe('.atelier/specs/retry.md')
    expect(engine.agent('build orchestrator') === undefined).toBe(false)

    // /atelier init is the one place that does not swallow it: the command fails, and answers nothing of its own.
    expect(await $.command.run(command('init')).then(answer => answer?.text ?? null, () => null)).toBe(null)
    expect(engine.files.get(IGNORE)).toBe('runs/\n')
  })
}

test('a publish brings .atelier/.gitignore up to date once per load of the mod: the publishes that follow leave it as it is', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]', '.atelier/specs/retry.md': '# Retry' })
  const ours = (): string[] => engine.writes.filter(write => write.path === IGNORE).map(write => write.text)
  const boards = (): number => engine.writes.filter(write => write.path.startsWith('.atelier/runs/')).length

  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await engine.tick()
  // The first publish of the load: there was no file, and it wrote it.
  expect(ours()).toEqual([KEPT_OUT])

  // An older file is put back. A subject set, changed and cleared: three publishes, with no run and no init.
  engine.files.set(IGNORE, 'runs/\nworktrees/\n')
  engine.writes.length = 0

  for (const subject of ['Retry policy', 'Backoff', '']) {
    const before = boards()

    await $.command.run(command(('focus ' + subject).trim()))
    await engine.tick()
    // The board was written again, and the .gitignore was not.
    expect(boards()).toBeGreaterThan(before)
    expect(ours()).toEqual([])
    expect(engine.files.get(IGNORE)).toBe('runs/\nworktrees/\n')
  }

  // Nor where there is none any more.
  engine.files.delete(IGNORE)
  await $.command.run(command('focus Retry policy'))
  await engine.tick()
  expect(ours()).toEqual([])
  expect(engine.files.has(IGNORE)).toBe(false)
})

test('the placing of a layer alone brings .atelier/.gitignore up to date, before git adds the worktree, though the run then never starts', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]\nworktree: { setup: npm ci }', '.atelier/specs/retry.md': '# Retry' })
  const repo = engine.setRepo()
  const ours = () => engine.writes.filter(write => write.path === IGNORE)
  const at = (name: string): string => '/proj/.atelier/worktrees/' + name

  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await engine.tick()

  // The publish had its turn: an older file is put back, for the placing of the layer alone.
  engine.files.set(IGNORE, 'runs/\nworktrees/\n')
  engine.writes.length = 0
  // atelier makes the worktree itself, the setup fails in it, and the start is refused: no run starts.
  engine.setHookExit('npm ci', 1)
  expect(((await $.tool.run(starting(TASKS))).deny ?? '').startsWith('worktree.setup failed in ' + at('retry') + ', so the run did not start and no layer was added to the stack.')).toBe(true)
  await engine.settle()
  expect(repo.worktrees.map(tree => tree.path)).toEqual([at('retry')])
  expect(runOf(engine)).toBe(null)
  // The person's lines, then the three, in one write.
  expect(engine.files.get(IGNORE)).toBe('runs/\nworktrees/\n*\n!.gitignore\n!*.yml\n')
  expect(ours().map(write => write.text)).toEqual(['runs/\nworktrees/\n*\n!.gitignore\n!*.yml\n'])

  // It was asked for before git was asked to add the worktree.
  const added = engine.gits.findIndex(line => line.startsWith('worktree add'))

  expect(added).toBeGreaterThan(-1)
  expect(ours()[0]?.gits).toBeLessThan(added + 1)

  // No file, in the same way: the three lines, written only if there is still none.
  engine.files.delete(IGNORE)
  engine.writes.length = 0
  expect(((await $.tool.run(starting(TASKS))).deny ?? '').startsWith('worktree.setup failed in ' + at('retry-2') + ', ')).toBe(true)
  expect(engine.files.get(IGNORE)).toBe(KEPT_OUT)
  expect(ours().map(write => [write.text, write.ifVersion])).toEqual([[KEPT_OUT, 0]])

  // A write that fails there is swallowed: the worktree is made all the same, and what refuses the start is the setup, not the write.
  engine.files.set(IGNORE, 'runs/\n')
  engine.locked.add(IGNORE)
  engine.writes.length = 0
  expect(((await $.tool.run(starting(TASKS))).deny ?? '').startsWith('worktree.setup failed in ' + at('retry-3') + ', ')).toBe(true)
  expect(ours().length).toBe(1)
  expect(engine.files.get(IGNORE)).toBe('runs/\n')
  expect(repo.worktrees.map(tree => tree.path)).toEqual([at('retry'), at('retry-2'), at('retry-3')])
  expect(runOf(engine)).toBe(null)
})

test('a layer placed under .atelier/ has no line of its own in .atelier/.gitignore, wherever worktree.dir puts it there', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]\nworktree: { dir: .atelier/trees }', '.atelier/specs/retry.md': '# Retry' })

  engine.setRepo()
  await $.session.start(SESSION)
  await $.command.run(command('on'))

  const started = String((await $.tool.run(starting(TASKS))).result)

  expect(started.includes('a git worktree at /proj/.atelier/trees/retry, on the branch atelier/retry')).toBe(true)
  // The * line covers the folder, whatever its name: no trees/ line, and no runs/ one.
  expect(engine.files.get(IGNORE)).toBe(KEPT_OUT)
  expect(engine.writes.filter(write => write.path === IGNORE).every(write => write.text === KEPT_OUT)).toBe(true)
})

test('a session in a subfolder of the repository works in that subfolder of the worktree, which git spells its own way', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]', '.atelier/specs/retry.md': '# Retry' })
  const repo = engine.setRepo()
  const tree = '/real/proj/.atelier/worktrees/retry'

  repo.prefix = 'packages/web/'
  repo.spelled = ['/proj/', '/real/proj/']
  await $.session.start(SESSION)
  await $.command.run(command('on'))

  const started = String((await $.tool.run(starting(TASKS))).result)

  // The layer is the worktree as git lists it; the run's folder is the session's subfolder in it.
  expect(started.includes('a git worktree at ' + tree + ', on the branch atelier/retry')).toBe(true)
  expect(started.includes('Its folder there is ' + tree + '/packages/web, as this one is of the repository.')).toBe(true)
  await engine.settle()
  expect(runOf(engine).cwd).toBe(tree + '/packages/web')
  expect(engine.agent('build orchestrator')?.cwd).toBe(tree + '/packages/web')
  await $.command.run(command('stop'))
  await engine.settle()
  // Found by its folder as git spells it, it is worked in again, then dropped.
  expect(String((await $.tool.run(starting(TASKS, { layer: 'retry' }))).result).includes('It works in layer retry again')).toBe(true)
  await $.command.run(command('stop'))
  await engine.settle()
  expect((await $.command.run(command('drop retry'))).text).toBe('Layer retry is dropped: its worktree at ' + tree + ' is removed, and its branch atelier/retry is kept.')
  expect(engine.gits.at(-1)).toBe('worktree remove ' + tree)
})

test('outside git, or with worktree.enabled false, a run works in the session\'s folder as before', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]\ntest: { command: npm test }', '.atelier/specs/retry.md': '# Retry' })

  await $.session.start(SESSION)
  await $.command.run(command('on'))
  // Not a repository: no stack to name.
  expect((await $.tool.run(starting(TASKS, { on: 'base' }))).deny).toBe('This folder is not in a git repository: a run works in the session\'s folder, and there is no stack. Start it without on and layer.')

  const started = String((await $.tool.run(starting(TASKS))).result)

  expect(started.includes('layer')).toBe(false)
  await engine.settle()
  expect([runOf(engine).layer, runOf(engine).cwd, runOf(engine).branch]).toEqual(['', '', ''])
  expect(engine.agent('build orchestrator')?.cwd).toBe('')
  expect(engine.agent('build orchestrator')?.prompt.includes('You work in')).toBe(false)
  expect(engine.snapshots).toEqual([''])
  // Outside a worktree, a path outside the project is not the guard's to judge.
  expect((await $.tool.call(call('Write', { file_path: '/elsewhere/notes.md', content: 'x' }, engine.agent('build orchestrator')?.agentId))).deny).toBe(undefined)
  await $.agent.report(report(engine.agent('build orchestrator')?.agentId ?? '', 'atelier:orchestrator-build', 'Built.'))
  await engine.settle()
  expect(engine.prompts.at(-1)?.includes('Layer ')).toBe(false)
  expect(engine.gits.some(line => /^(worktree|commit|add)/.test(line))).toBe(false)
  expect(engine.files.has('.git/info/exclude')).toBe(false)
})

test('worktree.enabled false: a run in a repository works in the session\'s folder, and the lead is told of no stack', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]\nworktree: { enabled: false }', '.atelier/specs/retry.md': '# Retry' })

  engine.setRepo()
  await $.session.start(SESSION)
  expect(((await $.command.run(command('on'))).context?.[0] ?? '').includes('Stack.')).toBe(false)
  expect((await $.tool.run(starting(TASKS, { layer: 'retry' }))).deny).toBe('worktree.enabled is false in the config in force: a run works in the session\'s folder, and there is no stack. Start it without on and layer.')
  await $.tool.run(starting(TASKS))
  await engine.settle()
  expect(runOf(engine).cwd).toBe('')
  expect(engine.agent('build orchestrator')?.cwd).toBe('')
  expect(engine.gits.some(line => line.startsWith('worktree'))).toBe(false)
  // Nor does atelier write in the repository's info/exclude.
  expect(engine.files.has('.git/info/exclude')).toBe(false)
})

test('a run 0.2.0 stored, with no layer and no stack, still loads, and the next run makes the first layer', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]', '.atelier/specs/retry.md': '# Retry' })
  const old = {
    id: 'retry-old',
    specPath: '.atelier/specs/retry.md',
    startedAt: 0,
    phase: 'done',
    stage: 'build',
    stages: DEFAULT_CONFIG.stages.slice(0, 2),
    passes: [{ id: 1, stage: 'build', state: 'over', verdict: 'pass', startedAt: 0, endedAt: 10, from: '', sent: '', report: 'Built.', fix: '', decide: '', answer: '', outcome: 'passed' }],
    returns: {},
    granted: {},
    returning: [],
    tasks: [],
    workers: [],
    questions: [],
    log: [],
    tests: null,
    base: null,
  }

  stored(on, old)
  engine.setRepo()
  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await engine.settle()

  const run = runOf(engine)

  expect([run.phase, run.layer, run.cwd, run.branch]).toEqual(['done', '', '', ''])
  expect(run.passes.length).toBe(1)
  expect(String((await $.tool.call(call('status'))).result).includes('Run retry-old (.atelier/specs/retry.md): done')).toBe(true)
  expect((await $.command.run(command('drop retry'))).text).toBe('There is no layer "retry". This session\'s stack has no layer.')
  expect(String((await $.tool.run(starting(TASKS))).result).includes('new layer of the stack, retry: a git worktree')).toBe(true)
})

/** Every run as the mod last wrote it beside the board, in the order they started. */
const runsOf = (engine: { files: Map<string, string> }): Run[] =>
  [...engine.files].filter(([name]) => name.startsWith('.atelier/runs/') && name.endsWith('/state.json')).map(([, text]) => JSON.parse(text) as Run)

/** The last run of a layer, as the mod last wrote it. */
const inLayer = (engine: { files: Map<string, string> }, layer: string): Run => runsOf(engine).findLast(run => run.layer === layer) as Run

test('two runs go side by side, each in its layer, with its own agents, folder, commands, questions and last message', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': 'stages: [design, build, tests]\ntest: { command: npm test }',
    '.atelier/specs/retry.md': '# Retry policy',
    '.atelier/specs/backoff.md': '# Backoff',
  })
  const repo = engine.setRepo()
  const at = (name: string) => '/proj/.atelier/worktrees/' + name
  const start = async (spec: string) => String((await $.tool.run({ tool: 'mcp__atelier__start', spec_path: '.atelier/specs/' + spec + '.md', tasks: TASKS } as never)).result)

  await $.session.start(SESSION)
  expect(((await $.command.run(command('on'))).context?.[0] ?? '').includes(' Several runs may be under way at once, one per layer, up to 3 (max_runs)')).toBe(true)
  await start('retry')
  await engine.settle()

  const retry = inLayer(engine, 'retry')

  // The layer below has a run under way: the new layer starts from its last commit, without what that run makes.
  expect((await start('backoff')).includes('Layer retry has run ' + retry.id + ' under way: the new layer starts from its last commit, without what that run is making.')).toBe(true)
  expect(engine.gits.includes('worktree add -b atelier/backoff ' + at('backoff') + ' atelier/retry')).toBe(true)
  await engine.settle()

  const backoff = inLayer(engine, 'backoff')
  const [o1, o2] = engine.agents('atelier:orchestrator-build')

  expect([inLayer(engine, 'retry').phase, backoff.phase]).toEqual(['running', 'running'])
  expect([o1?.cwd, o2?.cwd]).toEqual([at('retry'), at('backoff')])
  expect(o2?.description.includes(backoff.id)).toBe(true)

  // An orchestrator's tool acts on its own run: the agents start in its worktree, and are that run's.
  const dispatched = $.tool.call(call('dispatch', {}, o2?.agentId))

  await engine.settle(2)

  const team = engine.spawned.filter(agent => agent.description.endsWith('(' + backoff.id + ')') && agent.agentId !== o2?.agentId)

  expect(team.length).toBe(4)
  expect(team.every(agent => agent.cwd === at('backoff'))).toBe(true)
  expect(inLayer(engine, 'backoff').workers.length).toBe(5)
  expect(inLayer(engine, 'retry').workers.length).toBe(1)

  // The write guard judges a path in the folder of the caller's run.
  const impl = team.find(agent => agent.type === 'atelier:implementer')?.agentId

  expect((await $.tool.call(call('Write', { file_path: at('retry') + '/src/backoff.ts', content: 'x' }, impl))).deny?.includes('is outside ' + at('backoff') + ', the worktree this run works in')).toBe(true)
  expect((await $.tool.call(call('Write', { file_path: at('backoff') + '/src/backoff.ts', content: 'x' }, impl))).deny).toBe(undefined)
  expect((await $.tool.call(call('Edit', { file_path: at('backoff') + '/src/backoff.ts' }, o1?.agentId))).deny?.includes('is outside ' + at('retry'))).toBe(true)

  // Each agent's report lands in its run.
  for (const agent of team) {
    await $.agent.report(report(agent.agentId, agent.type, 'done'))
  }

  expect(String((await dispatched).result).includes('implementers-1')).toBe(true)
  await engine.settle(1)
  expect(inLayer(engine, 'backoff').workers.filter(worker => worker.status === 'done').length).toBe(4)
  expect(inLayer(engine, 'retry').workers.map(worker => worker.status)).toEqual(['running'])

  // A question of each run: its id is the session's, and its message names the run and its layer.
  const asked1 = $.tool.call(call('escalate', { question: 'Which delay?' }, o1?.agentId))

  await engine.settle(1)

  const asked2 = $.tool.call(call('escalate', { question: 'How many tries?' }, o2?.agentId))

  await engine.settle(1)
  expect(engine.prompts.some(text => text.startsWith('The build orchestrator of run ' + retry.id + ', in layer retry, has a question (q1)'))).toBe(true)
  expect(engine.prompts.some(text => text.startsWith('The build orchestrator of run ' + backoff.id + ', in layer backoff, has a question (q2)'))).toBe(true)

  // The band: a row of steps for each run, led by its layer, and no branch on the first row.
  const band = await bandText($)

  expect(band.includes('⎇')).toBe(false)
  expect(band.includes('retry  ✓ design ─ ● build')).toBe(true)
  expect(band.includes('backoff  ✓ design ─ ● build')).toBe(true)
  expect(band.includes('1 question for you')).toBe(true)

  // The status: the stack, then each run under way; the lead's note, a line for each.
  const status = String((await $.tool.call(call('status'))).result)

  expect(status.includes('  retry: branch atelier/retry, on main, no commit yet, in ' + at('retry') + '; run ' + retry.id + ' is under way in it')).toBe(true)
  expect(status.includes('2 runs under way, 3 at most at once (max_runs):\nRun ' + retry.id + ' (.atelier/specs/retry.md), in layer retry on the branch atelier/retry: at build')).toBe(true)
  expect(status.includes('Run ' + backoff.id + ' (.atelier/specs/backoff.md), in layer backoff on the branch atelier/backoff: at build')).toBe(true)
  expect(status.includes('  Question q2 waits for an answer: How many tries?')).toBe(true)
  expect(((await $.prompt.submit(typed('Where are we?'))).context ?? []).join('\n').includes('2 runs under way (max_runs: 3):\n- run ' + retry.id + ' is at build, in layer retry (atelier/retry)')).toBe(true)

  // Each question is answered by its id, whatever its run.
  expect((await $.tool.call(call('answer', { question_id: 'q2', answer: 'Three.' }))).result).toBe('Sent to the orchestrator, which goes on.')
  expect(String((await asked2).result)).toBe('Answer to q2: Three.')
  expect((await $.tool.call(call('answer', { question_id: 'q1', answer: 'One second.' }))).result).toBe('Sent to the orchestrator, which goes on.')
  expect(String((await asked1).result)).toBe('Answer to q1: One second.')
  expect([inLayer(engine, 'retry').questions.map(question => question.id), inLayer(engine, 'backoff').questions.map(question => question.id)]).toEqual([['q1'], ['q2']])

  // The board: the stack on top, then a block for each run, both open while under way.
  const board = engine.files.get('.atelier/runs/board.html') ?? ''

  expect(board.indexOf('<h2>Stack</h2>') < board.indexOf('<details class="run"')).toBe(true)
  expect(board.includes('<details class="run" id="r:' + retry.id + '" open>')).toBe(true)
  expect(board.includes('<details class="run" id="r:' + backoff.id + '" open>')).toBe(true)
  expect(board.includes('<a href="#r:' + backoff.id + '"')).toBe(true)

  // One run ends, its tests run and its work is committed in its worktree, while the other goes on.
  repo.dirty.set(at('backoff'), ' M src/backoff.ts\n')
  await $.agent.report(report(o2?.agentId ?? '', 'atelier:orchestrator-build', 'Built T1 and T2.'))
  await engine.settle()
  expect(engine.cwds).toEqual([at('backoff')])
  expect([inLayer(engine, 'backoff').phase, inLayer(engine, 'retry').phase]).toEqual(['done', 'running'])
  expect(repo.commits.map(commit => commit.folder)).toEqual([at('backoff')])
  expect(engine.prompts.at(-1)?.startsWith('Run ' + backoff.id + ', in layer backoff, is done: it went through build, tests.')).toBe(true)

  // The run that ended is closed on the board, after the one under way; the band reads as it does for one run.
  const after = engine.files.get('.atelier/runs/board.html') ?? ''

  expect(after.includes('<details class="run" id="r:' + backoff.id + '"><summary>')).toBe(true)
  expect(after.indexOf('id="r:' + retry.id + '"') < after.indexOf('id="r:' + backoff.id + '"')).toBe(true)
  expect((await bandText($)).includes(' · ⎇ atelier/retry')).toBe(true)
  expect((await bandText($)).includes('retry  ✓')).toBe(false)
  expect(String((await $.tool.call(call('status'))).result).includes('1 run under way, 3 at most at once (max_runs):\nRun ' + retry.id)).toBe(true)
  expect(String((await $.tool.call(call('status'))).result).includes('The last run that ended:\nRun ' + backoff.id + ' (.atelier/specs/backoff.md), in layer backoff on the branch atelier/backoff: done')).toBe(true)

  // Then the other, in its own worktree, with its own last message.
  repo.dirty.set(at('retry'), ' M src/retry.ts\n')
  await $.agent.report(report(o1?.agentId ?? '', 'atelier:orchestrator-build', 'Built.'))
  await engine.settle()
  expect(engine.cwds).toEqual([at('backoff'), at('retry')])
  expect(repo.commits.map(commit => commit.folder)).toEqual([at('backoff'), at('retry')])
  expect(engine.prompts.at(-1)?.startsWith('Run ' + retry.id + ', in layer retry, is done: it went through build, tests.')).toBe(true)
  // What each changed was read in its own folder.
  expect([...new Set(engine.snapshots)].sort()).toEqual([at('backoff'), at('retry')])
})

test('runs under way are capped by max_runs and one to a layer, and /atelier stop takes one by its id or layer, or all', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': 'stages: [design, build]\nmax_runs: 4',
    '.atelier/specs/retry.md': '# Retry',
    '.atelier/specs/backoff.md': '# Backoff',
  })
  const start = async (spec: string, input: Record<string, unknown> = {}) => {
    const out = await $.tool.run({ tool: 'mcp__atelier__start', spec_path: '.atelier/specs/' + spec + '.md', tasks: TASKS, ...input } as never)

    await engine.settle()

    return out
  }

  engine.setRepo()
  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await start('retry')
  await start('backoff')

  // A layer has one run at a time.
  expect((await start('retry', { layer: 'retry' })).deny).toBe(
    'Run ' + inLayer(engine, 'retry').id + ' is under way in layer retry, at build, and a layer has one run at a time. Wait for its last message, have the person stop it with /atelier stop retry, or start this run in a layer of its own.',
  )
  await start('retry', { on: 'base' })
  await start('backoff', { on: 'base' })

  const names = ['retry', 'backoff', 'retry-2', 'backoff-2']
  const ids = names.map(name => inLayer(engine, name).id)

  expect(new Set(ids).size).toBe(4)

  // The band: three rows of steps, then how many more.
  const band = await bandText($)

  expect(['retry  ', 'backoff  ', 'retry-2  '].every(label => band.includes(label))).toBe(true)
  expect(band.includes('backoff-2  ')).toBe(false)
  expect(band.includes('+1 more')).toBe(true)

  // max_runs: no fifth.
  expect((await start('retry', { on: 'base' })).deny).toBe(
    '4 runs under way, as many as max_runs allows (4): ' + names.map((name, index) => ids[index] + ' in layer ' + name + ', at build').join('; ') +
      '. Wait for the last message of one, or have the person stop one with /atelier stop <run id or layer>.',
  )

  // A run in the session's folder goes alone: with worktrees off, none starts beside the runs under way.
  engine.files.set('.atelier/atelier.yml', 'stages: [design, build]\nmax_runs: 4\nworktree: { enabled: false }')
  expect((await start('retry')).deny).toBe(
    'Run ' + ids[0] + ' is still under way, at build. A new run would work in the session\'s folder (worktree.enabled is false): a run there goes alone. Wait for its last message, or have the person stop it with /atelier stop.',
  )
  engine.files.set('.atelier/atelier.yml', 'stages: [design, build]\nmax_runs: 4')

  // Alone, /atelier stop lists them; a name it does not know too.
  const list = names.map((name, index) => ids[index] + ' (layer ' + name + '), at build').join('; ')

  expect((await $.command.run(command('stop'))).text).toBe('4 runs are under way: ' + list + '. /atelier stop <run id or layer> stops one, /atelier stop all stops them all.')
  expect((await $.command.run(command('stop nope'))).text).toBe('No run under way is "nope". Under way: ' + list + '. /atelier stop <run id or layer> stops one, /atelier stop all stops them all.')

  // An orchestrator of the first run waits on its agents.
  const [o1] = engine.agents('atelier:orchestrator-build')
  let isBack = false
  const dispatched = $.tool.call(call('dispatch', {}, o1?.agentId)).then(out => {
    isBack = true

    return out
  })

  await engine.settle(2)

  // By its layer: that run alone stops, its last message naming it and its layer; the other's call still waits.
  expect((await $.command.run(command('stop backoff'))).text).toBe('Run ' + ids[1] + ' is stopped: its last message goes to the design lead. An orchestrator at work ends at its next tool call; an agent mid-task finishes its turn.')
  await engine.settle()
  expect(engine.prompts.at(-1)?.startsWith('Run ' + ids[1] + ', in layer backoff, stopped at build: the person stopped it.')).toBe(true)
  expect(isBack).toBe(false)

  // By its id.
  expect((await $.command.run(command('stop ' + ids[2]))).text?.startsWith('Run ' + ids[2] + ' is stopped')).toBe(true)
  await engine.settle()
  expect(runsOf(engine).filter(run => run.phase === 'running').map(run => run.id)).toEqual([ids[0], ids[3]])

  // All the others, each with its last message; the waiting call is freed.
  const before = engine.prompts.length

  expect((await $.command.run(command('stop all'))).text).toBe('Runs ' + ids[0] + ', ' + ids[3] + ' are stopped: the last message of each goes to the design lead. An orchestrator at work ends at its next tool call; an agent mid-task finishes its turn.')
  expect(String((await dispatched).result).includes(': stopped')).toBe(true)
  await engine.settle()
  expect(engine.prompts.slice(before).map(text => text.slice(0, text.indexOf(':')))).toEqual(['Run ' + ids[0] + ', in layer retry, stopped at build', 'Run ' + ids[3] + ', in layer backoff-2, stopped at build'])
  expect((await $.command.run(command('stop'))).text).toBe('No run is under way.')
})

test('the run the first 0.3.0 stored under way is one of the runs as atelier loads, and goes on beside a new one', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'stages: [design, build]', '.atelier/specs/retry.md': '# Retry', '.atelier/specs/backoff.md': '# Backoff' })
  const path = '/proj/.atelier/worktrees/retry'
  const old = {
    id: 'retry-old',
    specPath: '.atelier/specs/retry.md',
    startedAt: 0,
    phase: 'running',
    stage: 'build',
    stages: DEFAULT_CONFIG.stages.slice(0, 2),
    passes: [{ id: 1, stage: 'build', state: 'starting', verdict: null, startedAt: 0, endedAt: null, from: '', sent: '', report: '', fix: '', decide: '', answer: '', outcome: '' }],
    returns: {},
    granted: {},
    returning: [],
    tasks: [],
    workers: [],
    questions: [{ id: 'q1', text: 'Which delay?', askedAt: 0, answer: 'One second.', about: 'escalate', pass: 1 }],
    log: [{ at: 0, text: 'run started on the spec alone' }],
    tests: null,
    base: null,
    layer: 'retry',
    cwd: path,
    branch: 'atelier/retry',
  }

  stored(on, old)
  engine.setRepo()
  await $.session.start(SESSION)
  await $.command.run(command('on'))
  await engine.settle()

  // It goes on where it was, in its worktree.
  expect(engine.agent('build orchestrator')?.cwd).toBe(path)
  expect(String((await $.tool.call(call('status'))).result).includes('1 run under way, 3 at most at once (max_runs):\nRun retry-old (.atelier/specs/retry.md), in layer retry on the branch atelier/retry: at build')).toBe(true)

  // A new run starts beside it, and its first question follows the ones the old run holds.
  await $.tool.run(starting(TASKS))
  await engine.settle()
  expect(runsOf(engine).map(run => [run.id === 'retry-old', run.phase])).toEqual([[true, 'running'], [false, 'running']])

  const [, next] = engine.agents('atelier:orchestrator-build')

  const asked = $.tool.call(call('escalate', { question: 'How many tries?' }, next?.agentId))

  await engine.settle(1)
  expect(engine.prompts.at(-1)?.includes('has a question (q2)')).toBe(true)
  expect((await $.tool.call(call('answer', { question_id: 'q2', answer: 'Three.' }))).result).toBe('Sent to the orchestrator, which goes on.')
  expect(String((await asked).result)).toBe('Answer to q2: Three.')
})

test('a run\'s agents have their file asks answered inside their own run\'s worktree, and nothing else', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': 'stages: [design, build]\nworktree: { dir: ../trees }\nteams: { testers: { permission_mode: default } }',
    '.atelier/specs/retry.md': '# Retry',
    '.atelier/specs/backoff.md': '# Backoff',
  })

  // What the session's own rules answer beneath atelier: here, the person is asked.
  on('classic.PermissionRequest', () => ({ decision: { behavior: 'deny' as const, message: 'the person is asked' } }))
  engine.setRepo()
  await $.session.start(SESSION)
  await $.command.run(command('on'))

  for (const spec of ['retry', 'backoff']) {
    await $.tool.run({ tool: 'mcp__atelier__start', spec_path: '.atelier/specs/' + spec + '.md', tasks: TASKS } as never)
    await engine.settle()
  }

  // Worktrees outside the project's folder.
  expect([inLayer(engine, 'retry').cwd, inLayer(engine, 'backoff').cwd]).toEqual(['/trees/retry', '/trees/backoff'])

  const [o1, o2] = engine.agents('atelier:orchestrator-build')
  const dispatched = $.tool.call(call('dispatch', {}, o1?.agentId))

  await engine.settle(2)

  const workers = inLayer(engine, 'retry').workers
  const impl = workers.find(worker => worker.team === 'implementers')?.id
  const tester = workers.find(worker => worker.team === 'testers')?.id
  const ask = async (agentId: string | undefined, tool: string, input: Record<string, unknown>, cwd = '/trees/retry', mode = 'acceptEdits') =>
    (await $.classic.PermissionRequest({ tool_name: tool, tool_input: input, ...(agentId === undefined ? {} : { agent_id: agentId }), cwd, permission_mode: mode })).decision
  const allowed = (tree: string) => ({ behavior: 'allow', updatedPermissions: [{ type: 'addDirectories', directories: [tree], destination: 'session' }] })
  const asked = { behavior: 'deny', message: 'the person is asked' }

  // Reading is open: in the run's worktree, by any of its agents, a relative path from the agent's folder.
  expect(await ask(impl, 'Read', { file_path: 'src/retry.ts' })).toEqual(allowed('/trees/retry'))
  expect(await ask(tester, 'Read', { file_path: '/trees/retry/src/retry.ts' })).toEqual(allowed('/trees/retry'))
  expect(await ask(impl, 'Glob', { pattern: '**/*.ts' })).toEqual(allowed('/trees/retry'))
  expect(await ask(impl, 'Grep', { pattern: 'retry', path: '/trees/retry/src' })).toEqual(allowed('/trees/retry'))
  expect(await ask(o2?.agentId, 'Read', { file_path: '/trees/backoff/src/backoff.ts' }, '/trees/backoff')).toEqual(allowed('/trees/backoff'))

  // Writing: where the team writes and accepts edits without asking.
  expect(await ask(impl, 'Write', { file_path: '/trees/retry/src/retry.ts', content: 'x' })).toEqual(allowed('/trees/retry'))
  expect(await ask(impl, 'Edit', { file_path: 'src/retry.ts', old_string: 'a', new_string: 'b' })).toEqual(allowed('/trees/retry'))

  // Everything else is the session's rules' to answer.
  expect(await ask(tester, 'Write', { file_path: '/trees/retry/tests/retry.test.ts', content: 'x' })).toEqual(asked)
  expect(await ask(impl, 'Write', { file_path: '/trees/retry/src/retry.ts', content: 'x' }, '/trees/retry', 'default')).toEqual(asked)
  expect(await ask(o2?.agentId, 'Write', { file_path: '/trees/backoff/notes.md', content: 'x' }, '/trees/backoff')).toEqual(asked)
  expect(await ask(impl, 'Read', { file_path: '/proj/src/retry.ts' })).toEqual(asked)
  expect(await ask(impl, 'Read', { file_path: '../backoff/src/backoff.ts' })).toEqual(asked)
  expect(await ask(impl, 'Write', { file_path: '/trees/backoff/src/backoff.ts', content: 'x' })).toEqual(asked)
  expect(await ask(impl, 'Glob', { pattern: '/etc/*' })).toEqual(asked)
  expect(await ask('a99', 'Read', { file_path: '/trees/retry/src/retry.ts' })).toEqual(asked)
  expect(await ask(undefined, 'Read', { file_path: '/trees/retry/src/retry.ts' })).toEqual(asked)
  expect(await ask(impl, 'Bash', { command: 'ls' })).toEqual(asked)

  for (const worker of inLayer(engine, 'retry').workers.filter(item => item.team !== 'orchestrator')) {
    await $.agent.report(report(worker.id, 'atelier:' + worker.team, 'done'))
  }

  await dispatched
})

const editorServer = (on: On, says: string) => {
  const started: { argv: readonly string[]; input: string }[] = []

  on('process.spawn', async function* (_, e) {
    started.push({ argv: e.argv, input: e.input ?? '' })
    yield { stream: 'stdout' as const, text: says + '\n' }

    // A stand-in for the child answers its end as a call on $ does.
    return { value: { code: says.startsWith('ATELIER_EDITOR_ERROR') ? 1 : 0, signal: null } } as never
  })

  return started
}

test('/atelier edit starts the workflow editor on what atelier reads here, and opens it', async ($, on) => {
  const engine = world(on, {
    '/home/u/.claude/atelier/default.yml': 'max_rounds: 1',
  })
  const started = editorServer(on, 'ATELIER_EDITOR http://127.0.0.1:4321/?t=abc')

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run(command('use'))

  const edited = (await $.command.run(command('edit'))).text ?? ''

  expect(edited).toBe(
    'The workflow editor is at http://127.0.0.1:4321/?t=abc\nSaving there writes the YAML: a run reads the config as it starts, and /atelier reload reads it now.',
  )
  expect(started.length).toBe(1)
  expect(started[0]?.argv[0]).toBe('node')
  expect(String(started[0]?.argv[1]).endsWith('/editor/server.mjs')).toBe(true)
  expect(started[0]?.argv.length).toBe(2)

  const start = JSON.parse(started[0]?.input ?? '{}')

  expect(start.cwd).toBe('/proj')
  expect(start.project).toEqual({ path: '/proj/.atelier/atelier.yml', init: TEMPLATE })
  expect(start.globals).toEqual({ dir: '/home/u/.claude/atelier', chosen: 'default' })
  expect(start.told).toEqual(DEFAULT_CONFIG)
  // No manifest could be read here: no version.
  expect(start.version).toBe('')
  // The browser is asked to open the page.
  expect(engine.commands.some(line => line.startsWith('sh -c (xdg-open "$1" || open "$1")') && line.endsWith(' http://127.0.0.1:4321/?t=abc'))).toBe(true)

  // A second edit starts a server afresh, on what is there now, the version of the mod's manifest included.
  const root = String(started[0]?.argv[1]).slice(0, -'/editor/server.mjs'.length)

  engine.files.set(root + '/.claude-plugin/plugin.json', JSON.stringify({ name: 'atelier', version: '9.9.9' }))
  engine.stored.set('use:/proj/.git', 'fast')
  await $.command.run(command('edit'))
  expect(started.length).toBe(2)
  expect(started[1]?.argv).toEqual(['node', root + '/editor/server.mjs'])
  expect(JSON.parse(started[1]?.input ?? '{}').globals.chosen).toBe('fast')
  expect(JSON.parse(started[1]?.input ?? '{}').version).toBe('9.9.9')
  expect((await $.command.run(command('nope'))).text?.includes('  edit    opens the workflow editor')).toBe(true)
})

test('/atelier edit says why the workflow editor did not start', async ($, on) => {
  const engine = world(on)

  editorServer(on, 'ATELIER_EDITOR_ERROR the editor needs Node 22.18 or later (this is v20.11.0)')
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  expect((await $.command.run(command('edit'))).text).toBe('The workflow editor could not start: the editor needs Node 22.18 or later (this is v20.11.0).')
  expect(engine.commands.some(line => line.includes('xdg-open'))).toBe(false)
})
