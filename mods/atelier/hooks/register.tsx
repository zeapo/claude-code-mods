import { atom, read, update } from 'claude-code'
import type { Hook, Register } from 'claude-code'

import type { Focus, Review, Run, Side, Task, Verdict, Worker } from '../types'
import { STEPS, ago, columnOf, renderBoard, stepOf } from './board'
import { GLOBAL_TEMPLATE, portable, DEFAULT_CONFIG, agentName, parseConfig, teamsAt, template } from './config'
import type { Angle, Config, Team } from './config'
import { detect, isRead, isSkipped } from './detect'
import { parseDiff } from './diff'
import type { Changes } from './diff'
import type { Toolchain } from './detect'
import { ownerOf, relativeTo } from './globs'
import type { Zone } from './globs'
import { leadBrief, leadReminder, orchestratorBrief, orchestratorPrompt, reviewerBrief, sortReview, teamPrompt, testersOf, workerBrief } from './prompts'

/** The engine interface, as every hook is handed it. */
type Api = Parameters<Hook<'session.start'>>[0]

const DIR = '.atelier'
const CONFIG_PATH = DIR + '/atelier.yml'
const RUNS = DIR + '/runs'
const BOARD_PATH = RUNS + '/board.html'

const STOPPED = 'The run was stopped by the person. End now with a short final report.'

/** What a team's agent ended with, or that it did not report in time. */
type Report = { status: 'completed' | 'failed' | 'stopped' | 'timeout'; text: string }

/** An agent the mod asks for, and what came of it. */
type SpawnAsk = { type: string; description: string; prompt: string }
type Started = { agentId: string; deny?: undefined } | { deny: string; agentId?: undefined }

const enabledAtom = atom({ plugin: 'atelier', key: 'enabled' } as const, false)
const briefedAtom = atom({ plugin: 'atelier', key: 'briefed' } as const, false)
const focusAtom = atom({ plugin: 'atelier', key: 'focus' } as const, null as Focus | null)
const runAtom = atom({ plugin: 'atelier', key: 'run' } as const, null as Run | null)
const designAtom = atom({ plugin: 'atelier', key: 'design' } as const, [] as Worker[])

// What a tool call of the orchestrator waits on. They live in this copy of
// the module: a reload of the mod mid-run loses them, and the call then
// answers at its timeout.
const reportWaiters = new Map<string, (report: Report) => void>()
// The report each agent at work owes, for a second call that waits on the same agent.
const awaited = new Map<string, Promise<Report>>()
const answerWaiters = new Map<string, (answer: string) => void>()
const spawnQueue: { ask: SpawnAsk; settle: (started: Started) => void }[] = []
const registered = new Map<string, () => Promise<void>>()
// Messages for the design lead, each a turn of its own once the session is idle.
const outbox: string[] = []
// Messages that wake an agent of a run for another round.
const wakeQueue: { agentId: string; text: string; settle: (isDelivered: boolean) => void }[] = []

let config: Config = DEFAULT_CONFIG
let configProblems: string[] = []
let hasConfigFile = false
// The config of the person's own that is laid over what was read off the
// project, when the project has no file: its name and where it is.
let globalInUse: { name: string; path: string } | null = null
// What the last scan of the project found: its config where it has no file.
let detected: Toolchain[] = []
let writes: Promise<void> = Promise.resolve()
// What the run of changesOf changed since it started, as last read.
let changes: Changes | null = null
let changesOf = ''
let isDiffing = false
// What agents were given, by run and file name: the files themselves are the run's.
const told = new Map<string, string>()
let toldCount = 0
let isIgnoreWritten = false

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(text).filter(item => item !== '') : []

const tail = (value: string, limit: number): string =>
  value.length <= limit ? value : '[' + (value.length - limit) + ' characters cut]\n' + value.slice(-limit)

/** One line of at most limit characters. */
const clip = (value: string, limit: number): string => {
  const line = value.replace(/\s+/g, ' ').trim()

  return line.length <= limit ? line : line.slice(0, limit - 1) + '…'
}

/**
 * What the transcript's row shows of an atelier tool call: a short value as
 * it is, a long one by its start, the tasks by id and title. A start's
 * contracts run to pages, and they are in the spec.
 */
const briefInput = (input: unknown): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(typeof input === 'object' && input !== null ? input : {}).map(([key, value]) => {
      const items = Array.isArray(value) ? value.map(item => (typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : null)) : []

      if (typeof value === 'string') {
        return [key, clip(value, 100)]
      }

      if (key === 'tasks' && items.length > 0) {
        return [key, clip(items.map((task, index) => (text(task?.id) || 'T' + (index + 1)) + ' ' + text(task?.title)).join('; '), 240)]
      }

      if (key === 'items' && items.length > 0) {
        return [key, clip(items.map(item => text(item?.team) + ' on ' + texts(item?.task_ids).join(', ') + ': ' + clip(text(item?.message), 80)).join('; '), 240)]
      }

      return [key, value]
    }),
  )

const plural = (count: number, word: string): string => count + ' ' + word + (count === 1 ? '' : 's')

const subjectOf = (focus: Focus): string => (focus.ref === '' ? '' : focus.ref + ' ') + focus.title

/** "#123 Retry policy" is a reference and a title; "Retry policy" a title alone. */
const focusOf = (value: string): Focus | null => {
  const trimmed = value.trim()

  if (trimmed === '') {
    return null
  }

  const [first = '', ...rest] = trimmed.split(/\s+/)
  const isRef = /^(#\d+|[A-Za-z][A-Za-z0-9]*-\d+|[\w.-]+\/[\w.-]+#\d+)$/.test(first)

  return isRef ? { ref: first, title: rest.join(' ') } : { ref: '', title: trimmed }
}

/**
 * Reads the project's toolchains off its files: the tree four folders deep,
 * what is fetched or built left out, and the text of the manifests.
 */
const scanProject = async ($: Api): Promise<Toolchain[]> => {
  const entries: string[] = []
  let level = ['']

  for (let depth = 0; depth < 4 && level.length > 0; depth += 1) {
    const listings = await Promise.all(
      level.slice(0, 200).map(async dir => ({ dir, listed: await $.fs.list(dir === '' ? '.' : dir).catch(() => []) })),
    )

    level = []

    for (const { dir, listed } of listings) {
      for (const entry of listed) {
        const path = (dir === '' ? '' : dir + '/') + entry.name

        if (entry.kind === 'file') {
          entries.push(path)
        } else if (entry.kind === 'dir' && !isSkipped(entry.name)) {
          entries.push(path + '/')
          level.push(path)
        }
      }
    }
  }

  const contents: Record<string, string> = {}

  await Promise.all(
    entries
      .filter(isRead)
      .slice(0, 60)
      .map(async path => {
        contents[path] = (await $.fs.read(path).catch(() => '')).slice(0, 200_000)
      }),
  )

  return detect(entries, contents)
}

const placeOf = (toolchain: Toolchain): string => toolchain.label + (toolchain.root === '' ? '' : ' under ' + toolchain.root + '/')

/**
 * The config in force: the project's file, or else what a scan of the project
 * gives (isScanning), so a project runs without one being written.
 */
// A global config's name is a file's name: no path in it.
const GLOBAL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** The folder of the person's own configs, outside any project; null where no home is known. */
const globalDir = async ($: Api): Promise<string | null> => {
  const set = await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined)
  const home = await $.env.get('HOME').catch(() => undefined)
  const root = set !== undefined && set !== '' ? set : home !== undefined && home !== '' ? home + '/.claude' : null

  return root === null ? null : root.replace(/\/+$/, '') + '/atelier'
}

/**
 * What names this repository, whichever worktree the session is in: git's
 * common folder. Outside git, the session's own folder.
 */
const repoKey = async ($: Api): Promise<string> => {
  try {
    const found = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeoutMs: 10_000 })

    if (found.exitCode === 0 && found.stdout.trim().startsWith('/')) {
      return found.stdout.trim()
    }
  } catch {
    // No git here.
  }

  return $.session.cwd()
}

/** The global config chosen for this repository with /atelier use; default when none was. */
const chosenGlobal = async ($: Api): Promise<string> => {
  const name = await $.store.get('use:' + (await repoKey($))).catch(() => undefined)

  return typeof name === 'string' && GLOBAL_NAME.test(name) ? name : 'default'
}

/** The names of the global configs there are, sorted. */
const globalNames = async ($: Api, dir: string): Promise<string[]> =>
  (await $.fs.list(dir).catch(() => []))
    .filter(entry => entry.kind === 'file' && entry.name.endsWith('.yml') && GLOBAL_NAME.test(entry.name.slice(0, -4)))
    .map(entry => entry.name.slice(0, -4))
    .sort()

const loadConfig = async ($: Api, isScanning = true): Promise<void> => {
  let source: string | null = null

  try {
    source = await $.fs.read(CONFIG_PATH)
  } catch {
    source = null
  }

  hasConfigFile = source !== null
  globalInUse = null

  if (source === null && !isScanning) {
    config = DEFAULT_CONFIG
    configProblems = []

    return
  }

  if (source !== null) {
    // The project's own file is the whole of its config.
    const parsed = parseConfig(source)

    config = parsed.config
    configProblems = parsed.problems

    return
  }

  detected = await scanProject($).catch(() => [])

  const told = parseConfig(template(detected))
  const dir = await globalDir($)

  config = told.config
  configProblems = told.problems

  if (dir === null) {
    return
  }

  // The person's own config, laid over what the project told.
  const name = await chosenGlobal($)
  const path = dir + '/' + name + '.yml'
  const own = await $.fs.read(path).catch(() => null)

  if (own === null) {
    if (name !== 'default') {
      configProblems = [...configProblems, 'the global config "' + name + '" chosen for this repository is not at ' + path + ' (/atelier use lists those there are)']
    }

    return
  }

  const laid = parseConfig(own, told.config)

  config = laid.config
  configProblems = [...configProblems, ...laid.problems.map(problem => name + '.yml: ' + problem)]
  globalInUse = { name, path }
}

const settingsOf = (team: { model: string; effort: string; permissionMode: string }) => ({
  ...(team.model === '' ? {} : { model: team.model }),
  effort: team.effort,
  ...(team.permissionMode === '' ? {} : { permissionMode: team.permissionMode }),
})

// No agent of a team messages or spawns: a run's one link is the orchestrator.
const NO_LINKS = ['SendMessage', 'Agent']
// A design or review team reads, and changes no file.
const NO_WRITES = ['Edit', 'Write', 'NotebookEdit', ...NO_LINKS]

/**
 * Registers the orchestrator and one agent type per team that is on, from
 * the config in force. A name registered again is replaced; the type of a
 * team the YAML no longer has is taken out.
 */
const registerAgents = async ($: Api): Promise<void> => {
  const kept = new Set<string>(['orchestrator'])
  const orchestrator = await $.agent.register({
    name: 'orchestrator',
    description: 'Keeps the teams of an atelier run in step. Started by mcp__atelier__start only.',
    prompt: orchestratorPrompt(config),
    tools: [
      'Read',
      'Grep',
      'Glob',
      'mcp__atelier__dispatch',
      'mcp__atelier__run_tests',
      'mcp__atelier__mark',
      'mcp__atelier__feedback',
      'mcp__atelier__escalate',
      'mcp__atelier__review',
    ],
    background: true,
    ...settingsOf(config.orchestrator),
  })

  registered.set('orchestrator', orchestrator.dispose)

  for (const team of config.teams.filter(item => item.max > 0)) {
    const made = await $.agent.register({
      name: agentName(team),
      description:
        team.description +
        (team.stage === 'design'
          ? ' Give it the spec\'s path' + (team.angles.length === 0 ? '' : ' and one angle') + '. Reads only; for the atelier design lead.'
          : ' Started by the orchestrator of an atelier run only.'),
      prompt: teamPrompt(team),
      ...(team.tools.length === 0 ? {} : { tools: team.tools }),
      disallowedTools: [...(team.stage === 'build' ? NO_LINKS : NO_WRITES), ...team.disallowedTools],
      // The lead waits for a design agent; a run's agents work behind it.
      ...(team.stage === 'design' ? {} : { background: true as const }),
      ...settingsOf(team),
    })

    kept.add(agentName(team))
    registered.set(agentName(team), made.dispose)
  }

  for (const [name, dispose] of [...registered]) {
    if (!kept.has(name)) {
      registered.delete(name)

      if (typeof dispose === 'function') {
        await dispose().catch(() => undefined)
      }
    }
  }
}

/** Wakes an agent with a message, from the session's timer as a spawn is: see drain. */
const wake = (agentId: string, message: string): Promise<boolean> =>
  new Promise(settle => {
    wakeQueue.push({ agentId, text: message, settle })
  })

/** Asks for an agent. The session's timer makes the spawn: see drain. */
const startAgent = (ask: SpawnAsk): Promise<Started> =>
  new Promise(settle => {
    spawnQueue.push({ ask, settle })
  })

/**
 * Starts and wakes the agents asked for and sends the lead its messages. It runs from
 * a timer set at the session's start and not from the tool call that asked:
 * a spawn made while handling a subagent's call counts one level deeper, and
 * the engine refuses one past its depth cap, while a timer's spawn is the
 * main conversation's own. A message sent from the timer waits on the
 * session alone, not on the call that wrote it.
 */
const drain = async ($: Api): Promise<void> => {
  for (let message = outbox.shift(); message !== undefined; message = outbox.shift()) {
    void Promise.resolve($.prompt.submit({ text: message })).catch(() => undefined)
  }

  for (let job = wakeQueue.shift(); job !== undefined; job = wakeQueue.shift()) {
    const { agentId, text: message, settle } = job

    try {
      settle((await $.session.send({ to: { agentId }, text: message })).isDelivered)
    } catch {
      settle(false)
    }
  }

  for (let job = spawnQueue.shift(); job !== undefined; job = spawnQueue.shift()) {
    const { ask, settle } = job

    try {
      const started = await $.agent.spawn({ subagentType: ask.type, description: ask.description, prompt: ask.prompt })

      if (started.deny !== undefined) {
        settle({ deny: started.deny })
      } else {
        // An answer without the id: the list names the agent by its description, which is its own.
        const agentId = started.agentId ?? (await $.agent.list().catch(() => [])).findLast(agent => agent.description === ask.description)?.id

        settle(agentId === undefined ? { deny: 'the agent started, but the engine gave no id for it' } : { agentId })
      }
    } catch (error) {
      settle({ deny: error instanceof Error ? error.message : String(error) })
    }
  }
}

/**
 * Writes the board and the run's state. One write at a time, in order: the
 * page is written beside its name and moved over it, so a browser that
 * reloads meanwhile reads a whole page.
 */
const publish = ($: Api): Promise<void> => {
  writes = writes
    .then(async () => {
      // What the mod writes under runs/ is no part of the project's history.
      if (!isIgnoreWritten) {
        await $.fs.write(DIR + '/.gitignore', 'runs/\n', { ifVersion: 0 }).catch(() => undefined)
        isIgnoreWritten = true
      }

      const run = await read($, runAtom)
      const messages: Record<string, string> = {}

      for (const entry of run?.log.slice(-80) ?? []) {
        if (run !== null && entry.detail !== undefined) {
          const key = run.id + '/' + entry.detail
          // After a reload of the mod the files still hold what was said.
          const body = told.get(key) ?? (await $.fs.read(RUNS + '/' + run.id + '/messages/' + entry.detail).catch(() => ''))

          told.set(key, body)
          messages[entry.detail] = body
        }
      }

      const html = renderBoard({
        run,
        changes: run !== null && changesOf === run.id ? changes : null,
        messages,
        design: await read($, designAtom),
        focus: await read($, focusAtom),
        isEnabled: await read($, enabledAtom),
        now: await $.clock.now(),
        refreshSeconds: config.boardRefreshSeconds,
      })

      await $.fs.write(BOARD_PATH + '.tmp', html)
      await $.fs.rename(BOARD_PATH + '.tmp', BOARD_PATH)

      if (run !== null) {
        await $.fs.write(RUNS + '/' + run.id + '/state.json', JSON.stringify(run, null, 2) + '\n')
      }
    })
    .catch(() => undefined)

  return writes
}

const logged = (run: Run, at: number, line: string, detail?: string): Run => ({
  ...run,
  log: [...run.log, { at, text: line, ...(detail === undefined ? {} : { detail }) }].slice(-200),
})

/**
 * Keeps what an agent was given, or what it reported, for the board to show
 * under the log's entry: a file of the run, whose name the entry carries. The session's
 * state holds that name alone.
 */
const tell = async ($: Api, runId: string, label: string, parts: readonly (readonly [string, string])[]): Promise<string> => {
  toldCount += 1

  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  const name = Math.round(await $.clock.now()).toString(36) + '-' + toldCount + '-' + slug + '.md'
  const body = parts.map(([title, part]) => '# ' + title + '\n\n' + part.trim() + '\n').join('\n')

  told.set(runId + '/' + name, body)
  await $.fs.write(RUNS + '/' + runId + '/messages/' + name, body).catch(() => undefined)

  return name
}

// Run through sh -c with an index of its own ($1), so the project's index and
// its working tree are left as they are. It writes the working tree as a tree
// object (the tracked files, and the untracked ones git does not ignore, those
// over 1 MB left out), prints the tree's name and, given a tree to compare
// with ($2), writes the diff from that one to $3, in the one form the board
// reads whatever the person's git config asks of a diff.
const SNAPSHOT = [
  'git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 3',
  'mkdir -p "$(dirname "$1")"',
  'export GIT_INDEX_FILE="$1"',
  '[ -f "$1" ] || git read-tree HEAD 2>/dev/null || git read-tree --empty',
  'git add -u >/dev/null 2>&1',
  'git ls-files -o --exclude-standard -z | xargs -0 sh -c \'for f; do [ -f "$f" ] && [ "$(wc -c <"$f")" -le 1048576 ] && printf "%s\\0" "$f"; done\' sh | xargs -0 git add -- >/dev/null 2>&1',
  'tree=$(git write-tree) || exit 4',
  'if [ -n "$2" ]; then git -c core.quotePath=false diff --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --relative -M "$2" "$tree" -- . ":(exclude).atelier/runs" | head -c 800000 > "$3"; fi',
  'printf "%s" "$tree"',
].join('\n')

/** The working tree as a git tree, compared with base when there is one; null outside a repository. */
const snapshot = async ($: Api, runId: string, base: string): Promise<string | null> => {
  try {
    const folder = RUNS + '/' + runId
    const done = await $.process.run(['sh', '-c', SNAPSHOT, 'sh', (await $.session.cwd()) + '/' + folder + '/git-index', base, folder + '/changes.diff'], { timeoutMs: 60_000 })
    const tree = done.stdout.trim()

    return done.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(tree) ? tree : null
  } catch {
    return null
  }
}

/**
 * Reads again what the run changed in the working tree since it started,
 * and writes the board with it. One reading at a time.
 */
const refreshChanges = async ($: Api, isWatching = false): Promise<void> => {
  const run = await read($, runAtom)
  const base = run?.base ?? null

  if (run === null || base === null || isDiffing || (isWatching && run.phase !== 'build' && run.phase !== 'review')) {
    return
  }

  isDiffing = true

  try {
    if ((await snapshot($, run.id, base)) === null) {
      return
    }

    const source = await $.fs.read(RUNS + '/' + run.id + '/changes.diff').catch(() => '')
    const zones = zonesOf(run)

    changes = {
      at: await $.clock.now(),
      isCut: source.length >= 780_000,
      files: parseDiff(source)
        .slice(0, 300)
        .map(file => ({
          ...file,
          owner: ownerOf(file.path, zones),
          taskIds: run.tasks.filter(task => Object.values(task.paths).some(paths => paths.includes(file.path))).map(task => task.id),
        })),
    }
    changesOf = run.id
  } finally {
    isDiffing = false
  }

  await publish($)
}

/** Changes the run, if there is one, and writes the board again. */
const mutate = async ($: Api, change: (run: Run, at: number) => Run): Promise<void> => {
  const at = await $.clock.now()

  await update($, runAtom, run => (run === null ? run : change(run, at)))
  void publish($)
}

const withTasks = (run: Run, ids: readonly string[], change: (task: Task) => Task): Run => ({
  ...run,
  tasks: run.tasks.map(task => (ids.includes(task.id) ? change(task) : task)),
})

const withSide = (run: Run, team: string, ids: readonly string[], side: Side): Run =>
  withTasks(run, ids, task => ({ ...task, sides: { ...task.sides, [team]: side } }))

/** Resolves with the agent's next report, or with a timeout once the team's wait is over. */
const waitReport = ($: Api, agentId: string): Promise<Report> => {
  const stop = new AbortController()

  const waiting = new Promise<Report>(resolve => {
    reportWaiters.set(agentId, report => {
      stop.abort()
      resolve(report)
    })
    $.clock.sleep(config.agentTimeoutMinutes * 60_000, { signal: stop.signal }).then(
      () => {
        if (reportWaiters.delete(agentId)) {
          resolve({ status: 'timeout', text: '' })
        }
      },
      () => undefined,
    )
  })

  awaited.set(agentId, waiting)
  void waiting.then(() => {
    if (awaited.get(agentId) === waiting) {
      awaited.delete(agentId)
    }
  })

  return waiting
}

/**
 * Waits on a promise of the module's own from inside a tool's hook. A hook
 * has ten seconds of its own time, which a wait on such a promise spends and
 * a process the hook runs does not: so the wait is spent beside a child that
 * sleeps, a short one again and again, as nothing ends one early.
 */
const held = async <T,>($: Api, waiting: Promise<T>): Promise<T> => {
  let isSettled = false
  const settled = waiting.then(value => {
    isSettled = true

    return value
  })

  while (!isSettled) {
    const from = await $.clock.now()

    await Promise.race([settled, $.process.run(['sleep', '20'], { timeoutMs: 60_000 }).catch(() => undefined)])

    if (!isSettled && (await $.clock.now()) - from < 5_000) {
      // No sleep to run here: the plain wait, which the engine cuts at ten seconds.
      break
    }
  }

  return settled
}

const sideAfter = (report: Report): Side => (report.status === 'completed' ? 'reported' : 'failed')

const reportBlock = (label: string, taskIds: readonly string[], report: Report): string =>
  '### ' + label + ' (' + taskIds.join(', ') + '): ' +
  (report.status === 'timeout' ? 'no report after ' + config.agentTimeoutMinutes + ' minutes' : report.status) +
  (report.text === '' ? '' : '\n' + tail(report.text, 8000))

/** What each build team owns in this run: its globs and the files its tasks name. */
const zonesOf = (run: Run): Zone[] =>
  teamsAt(config, 'build').map(team => ({
    team: team.name,
    globs: [...team.paths, ...run.tasks.flatMap(task => task.paths[team.name] ?? [])],
  }))

const shellQuote = (value: string): string => "'" + value.replace(/'/g, "'\\''") + "'"

type TestJob = { command: string }

/** Every command that runs tests here: the project's, then each build team's own. */
const suite = (): TestJob[] => [
  ...(config.test.command === '' ? [] : [{ command: config.test.command }]),
  ...teamsAt(config, 'build').filter(team => team.test.command !== '').map(team => ({ command: team.test.command })),
]

/**
 * The commands that run one task's tests alone: the project's and those of
 * the task's teams, each on the task's files where it has a form for that.
 * None where the project's command has no such form: the whole suite it is.
 */
const testsOf = (task: Task): TestJob[] | null => {
  const within = (form: string, files: readonly string[]): string => form.replaceAll('{paths}', files.map(shellQuote).join(' '))
  const files = task.paths.testers ?? []
  const jobs: TestJob[] = []

  if (config.test.command !== '') {
    if (config.test.taskCommand === '' || files.length === 0) {
      return null
    }

    jobs.push({ command: within(config.test.taskCommand, files) })
  }

  for (const team of teamsAt(config, 'build').filter(item => item.test.command !== '' && item.name in task.sides)) {
    const own = task.paths[team.name] ?? []

    jobs.push({ command: team.test.taskCommand !== '' && own.length > 0 ? within(team.test.taskCommand, own) : team.test.command })
  }

  return jobs.length === 0 ? null : jobs
}

type TaskInput = { tasks: Task[] } | { problem: string }

/**
 * The tasks of a start call, checked: each needs a title and a contract, its
 * id is its own, and its paths name build teams of the project. A built-in
 * team takes part in every task, a team of the project's in those that name it.
 */
const tasksOf = (value: unknown): TaskInput => {
  const build = teamsAt(config, 'build')

  if (build.length === 0) {
    return { problem: 'This project has no build team that is on (' + CONFIG_PATH + ').' }
  }

  if (!Array.isArray(value) || value.length === 0) {
    return { problem: 'tasks must be a list of at least one task.' }
  }

  const tasks: Task[] = []

  for (const [index, item] of value.entries()) {
    const fields = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>
    const id = text(fields.id) || 'T' + (index + 1)
    const title = text(fields.title)
    const contract = text(fields.contract)
    const paths: Record<string, string[]> = {}

    if (title === '' || contract === '') {
      return { problem: 'Task ' + id + ' needs a title and a contract: the names, signatures and behaviour every team works from.' }
    }

    if (tasks.some(task => task.id === id)) {
      return { problem: 'Two tasks share the id ' + id + '.' }
    }

    for (const [name, files] of Object.entries(typeof fields.paths === 'object' && fields.paths !== null ? fields.paths : {})) {
      if (!build.some(team => team.name === name)) {
        return { problem: 'Task ' + id + ' gives paths to "' + name + '", which is no build team of this project. The build teams: ' + build.map(team => team.name).join(', ') + '.' }
      }

      paths[name] = texts(files)
    }

    // Where each toolchain has its testers, a task says which write its tests.
    const testers = testersOf(build)

    if (testers.length > 0 && !build.some(team => team.name === 'testers') && !testers.some(team => paths[team.name] !== undefined)) {
      return { problem: 'Task ' + id + ' names no tester team: give it the test files of the one whose toolchain it touches, among ' + testers.map(team => team.name).join(', ') + '.' }
    }

    tasks.push({
      id,
      title,
      contract,
      paths,
      sides: Object.fromEntries(build.filter(team => team.isBuiltin || paths[team.name] !== undefined).map(team => [team.name, 'pending' as Side])),
      verdict: 'untested',
      rounds: 0,
      note: '',
    })
  }

  return { tasks }
}

/** The tasks shared out among at most count agents, in turn. */
const shareOut = (tasks: readonly Task[], count: number): Task[][] => {
  const groups: Task[][] = Array.from({ length: Math.max(1, Math.min(count, tasks.length)) }, () => [])

  tasks.forEach((task, index) => groups[index % groups.length]?.push(task))

  return groups
}

const IS_ON = 'atelier is on: the main loop is the design lead.'

const problemLines = (): string[] => configProblems.map(problem => '  problem: ' + problem)

/** The config in force, with what could not be read of it under it. */
const configLines = (withHint: boolean): string[] => [
  'Config: ' +
    (hasConfigFile
      ? CONFIG_PATH
      : (detected.length === 0 ? 'defaults: no toolchain was recognised here' : 'read off this project: ' + detected.map(placeOf).join('; ')) +
        (globalInUse === null ? '' : ', with your global config "' + globalInUse.name + '" laid over it (' + globalInUse.path + ')') +
        (!withHint ? '' : detected.length === 0 ? ' (/atelier init writes ' + CONFIG_PATH + ' to fill in)' : ' (/atelier init writes it to ' + CONFIG_PATH + ')')),
  ...problemLines(),
]

const testsLine = (): string =>
  'Tests: ' + (suite().length === 0 ? 'no command known (test.command in ' + CONFIG_PATH + ')' : suite().map(job => job.command).join(' ; '))

/**
 * What a command that read the config again answers with: the config in
 * force and the tests, and no more. /atelier status has the rest.
 */
const configBrief = (): string => [...configLines(false), testsLine()].join('\n')

const statusText = (isEnabled: boolean, focus: Focus | null, run: Run | null, design: readonly Worker[], now: number): string => {
  const lines = [
    isEnabled ? IS_ON : 'atelier is off. /atelier on turns it on for this session.',
    'Subject: ' + (focus === null ? 'none set' : subjectOf(focus)),
    ...configLines(true),
    testsLine(),
    'Teams: ' +
      config.teams
        .map(team => team.name + ' (' + team.stage + ', ' + (team.max === 0 ? 'off' : team.min + '-' + team.max) + (team.model === '' ? '' : ', ' + team.model) + ', ' + team.effort + ')')
        .join('; '),
  ]
  const reading = design.filter(agent => agent.status === 'running').length

  if (reading > 0) {
    lines.push(plural(reading, 'agent') + ' reading the design.')
  }

  if (run === null) {
    lines.push('No run yet.')

    return lines.join('\n')
  }

  lines.push(
    'Run ' + run.id + ' (' + run.specPath + '): ' + run.phase + ', started ' + ago(now - run.startedAt) + ' ago.',
    ...run.tasks.map(
      task =>
        '  ' + task.id + ' ' + task.title + ': ' + columnOf(task) + ' (' +
        Object.entries(task.sides).map(([team, side]) => team + ' ' + side).join(', ') + ', ' + task.verdict +
        (task.rounds > 0 ? ', round ' + task.rounds + '/' + Math.max(run.maxRounds, task.rounds) : '') + ')' + (task.note === '' ? '' : ' - ' + task.note),
    ),
  )

  if (run.tests !== null) {
    lines.push('Last tests: ' + (run.tests.exitCode === null ? 'did not finish' : 'exit ' + run.tests.exitCode) + ', ' + ago(now - run.tests.at) + ' ago.')
  }

  const running = run.workers.filter(worker => worker.status === 'running')

  lines.push('Agents running: ' + (running.length === 0 ? 'none' : running.map(worker => worker.label).join(', ')) + '.')

  for (const question of run.questions.filter(item => item.answer === null)) {
    lines.push('Question ' + question.id + ' waits for an answer: ' + question.text)
  }

  lines.push('Board: ' + BOARD_PATH + ' (/atelier board opens it).')

  return lines.join('\n')
}

const USAGE = [
  'Usage: /atelier on | off | status | board | focus [#ref] [title] | init | use [name] | save [name] | reload | stop',
  '  on      the main loop becomes the design lead for this session',
  '  board   opens the run\'s board in the browser',
  '  focus   sets what the band shows as the subject; alone, clears it',
  '  init    writes ' + CONFIG_PATH + ' from the toolchains found in the project; init force writes it again',
  '  use     lists your global configs; use <name> makes one the config of this repository, in every worktree that has no file of its own',
  '  save    save <name> keeps this project\'s config as a global one and uses it for this repository; with no project file, writes a starter',
  '  reload  reads the config again',
  '  stop    stops the run: the orchestrator is told at its next tool call',
].join('\n')

/** The run, when the caller is its orchestrator and it was not stopped; else why not. */
const runOf = async ($: Api, agentId: string | undefined): Promise<Run | string> => {
  const run = await read($, runAtom)
  const caller = run?.workers.find(worker => worker.id === agentId)

  if (run === null || agentId === undefined || caller?.stage !== 'orchestrator') {
    return 'Only the orchestrator of a run calls this tool.'
  }

  return run.phase === 'stopped' ? STOPPED : run
}

const readSpec = async ($: Api, run: Run): Promise<string> => {
  try {
    return await $.fs.read(run.specPath)
  } catch {
    return '(the spec at ' + run.specPath + ' could not be read)'
  }
}

/** Starts one agent of a build team on its tasks and waits for its report. */
const runWorker = async ($: Api, run: Run, team: Team, label: string, tasks: readonly Task[], prompt: string): Promise<string> => {
  const ids = tasks.map(task => task.id)
  const started = await startAgent({
    type: 'atelier:' + agentName(team),
    description: 'atelier ' + label + ' on ' + ids.join(', ') + ' (' + run.id + ')',
    prompt,
  })
  const agentId = started.agentId

  if (agentId === undefined) {
    await mutate($, (held, at) => logged(withSide(held, team.name, ids, 'failed'), at, label + ' did not start'))

    return reportBlock(label, ids, { status: 'failed', text: 'did not start: ' + started.deny })
  }

  const waiting = waitReport($, agentId)
  const given = await tell($, run.id, label, [['Instructions', teamPrompt(team)], ['Message', prompt]])

  await mutate($, (held, at) =>
    logged(
      {
        ...withSide(held, team.name, ids, 'working'),
        workers: [...held.workers, { id: agentId, team: team.name, stage: 'build', label, taskIds: ids, status: 'running', startedAt: at, endedAt: null, runs: 1 }],
      },
      at,
      label + ' started on ' + ids.join(', '),
      given,
    ),
  )

  const report = await held($, waiting)

  await mutate($, current => withSide(current, team.name, ids, sideAfter(report)))

  return reportBlock(label, ids, report)
}

/**
 * The run as it stands. A hook that has waited on its agents reads the run
 * as it was before the wait; an update reads it again, so this one writes
 * back what it read.
 */
const runNow = async ($: Api): Promise<Run | null> => {
  const seen: { run: Run | null } = { run: null }

  await update($, runAtom, run => {
    seen.run = run

    return run
  })

  return seen.run
}

/** The quick fixes the reviewers of a run ask for, under each one's label. */
const quickFixes = (run: Run): { label: string; quick: string }[] =>
  run.reviews.map((review: Review) => ({ label: review.label, quick: sortReview(review.text).quick })).filter(part => part.quick !== '')

/**
 * Hands the lead the reviews in one message, once the last is in: what each
 * reviewer sorted for it, then the quick fixes, which were the orchestrator's
 * to have made. closing is the orchestrator's report on those, when it ended
 * with the reviews in. Says whether the message went.
 */
const deliverReviews = async ($: Api, closing?: string): Promise<boolean> => {
  const run = await runNow($)

  if (run === null || run.phase !== 'review' || run.workers.some(worker => worker.stage === 'review' && worker.status === 'running')) {
    return false
  }

  const fixes = quickFixes(run)
  const body = [
    ...run.reviews.map((review: Review) => {
      const kept = sortReview(review.text).lead

      return '## ' + review.label + ' (' + review.status + ')\n\n' + (kept !== '' ? kept : review.text.trim() === '' ? '(no report)' : 'Nothing for the design lead.')
    }),
    ...(fixes.length === 0
      ? []
      : ['## Quick fixes ' + (closing === undefined ? 'nobody made' : 'sent to the orchestrator'), ...fixes.map(part => '### ' + part.label + '\n\n' + part.quick)]),
    ...(closing === undefined ? [] : ['## The orchestrator\'s report\n\n' + (closing.trim() === '' ? '(it ended without one)' : closing.trim())]),
  ].join('\n\n')
  const path = RUNS + '/' + run.id + '/review.md'
  const what =
    fixes.length === 0
      ? 'The reviewers\' reports follow'
      : closing === undefined
        ? 'The reviewers\' reports follow. The quick fixes they ask for did not reach the orchestrator, so none was made: they are listed under the reports'
        : 'The reviewers sorted what they found: what takes a decision follows, then the quick fixes, which went to the orchestrator, and its report on them'

  const message = 'Run ' + run.id + ' is built and its tests pass. ' + what + ' (also in ' + path + '). Go through them with the person: what to fix, what to leave.\n\n' + tail(body, 40_000)
  const given = await tell($, run.id, 'reviews', [['Message to the design lead', message]])

  await mutate($, (held, at) => logged({ ...held, phase: 'done' }, at, 'reviews delivered to the lead', given))
  await $.fs.write(path, '# Reviews of run ' + run.id + '\n\n' + body + '\n').catch(() => undefined)
  outbox.push(message)
  void refreshChanges($).catch(() => undefined)

  return true
}

/** The build team an agent works for in the run under way, when it is one. */
const crewOf = async ($: Api, agentId: string): Promise<{ team: Team; run: Run } | null> => {
  const run = await read($, runAtom)
  const worker = run?.workers.find(item => item.id === agentId)
  const team = worker?.stage === 'build' ? config.teams.find(item => item.name === worker.team) : undefined

  return run !== null && team !== undefined ? { team, run } : null
}

/** The path as the project names it, links resolved where the file exists. */
const projectPath = async ($: Api, path: string): Promise<string | null> => {
  const cwd = await $.session.cwd()

  try {
    const [root, target] = await Promise.all([$.fs.stat(cwd, { resolve: true }), $.fs.stat(path, { resolve: true })])

    if (root.realPath !== undefined && target.realPath !== undefined) {
      return relativeTo(root.realPath, target.realPath)
    }
  } catch {
    // A file not written yet has no real path: its spelling is judged.
  }

  return relativeTo(cwd, path)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'atelier',
      description: 'Turn the software factory on or off, open its board, set the subject, stop a run',
      argumentHint: '[on|off|status|board|focus|init|use|save|reload|stop]',
    })
    // A session with atelier off does not go through the project's files.
    await loadConfig($, await read($, enabledAtom))
    await registerAgents($)
    // The one place agents are started and the lead is written to: see drain.
    $.clock.every(250, () => {
      void drain($)
    })
    // While a run builds, the board follows what it changes.
    $.clock.every(10_000, () => {
      void refreshChanges($, true).catch(() => undefined)
    })

    // The design lead's tools: behind ToolSearch, so a session with atelier
    // off pays for their names alone.
    await $.tool.register({
      name: 'focus',
      description: 'Sets the subject the person sees above their prompt while atelier is on: what this session is working on, and its ticket, issue or branch when there is one. Call it as soon as the subject is known and each time it changes.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'A few words: the feature, the bug, the task.' },
          ref: { type: 'string', description: 'Its reference when there is one: #123, PROJ-42, a branch. Leave out when none.' },
        },
        required: ['title'],
        additionalProperties: false,
      },
    })
    await $.tool.register({
      name: 'start',
      description: 'Starts an atelier run from a spec the person has agreed to: an orchestrator dispatches implementers and testers on the tasks, runs the tests, sends each team what failed and, once they pass, starts the reviewers and has their quick fixes made. Returns as soon as the run has started; it goes on in the background.',
      inputSchema: {
        type: 'object',
        properties: {
          spec_path: { type: 'string', description: 'The spec file, usually .atelier/specs/<slug>.md.' },
          tasks: {
            type: 'array',
            description: 'The interface contract, one entry per task: a unit both teams can do alone.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Short and unique: T1, T2.' },
                title: { type: 'string' },
                contract: { type: 'string', description: 'What both teams work from: the names, the signatures, the behaviour, the errors and edge cases.' },
                paths: {
                  type: 'object',
                  description: 'The files of the task each build team owns, by team name: { "implementers": ["src/retry.ts"], "testers": ["tests/retry.test.ts"] }. No other team writes them. A team of the project\'s own takes part in the task only when it is named here.',
                  additionalProperties: { type: 'array', items: { type: 'string' } },
                },
              },
              required: ['title', 'contract'],
              additionalProperties: false,
            },
          },
        },
        required: ['spec_path', 'tasks'],
        additionalProperties: false,
      },
    })
    await $.tool.register({
      name: 'status',
      description: 'Says where atelier stands: the subject, the run\'s phase, each task, the agents running and the questions waiting.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    })
    await $.tool.register({
      name: 'answer',
      description: 'Answers a question the orchestrator of the run sent up, by its id. The orchestrator waits on it.',
      inputSchema: {
        type: 'object',
        properties: { question_id: { type: 'string' }, answer: { type: 'string' } },
        required: ['question_id', 'answer'],
        additionalProperties: false,
      },
    })

    // The orchestrator's tools: in its tool list from its first request.
    await $.tool.register({
      name: 'dispatch',
      isDeferred: false,
      description: 'Starts agents of one build team, or of all, on tasks of the run and returns each agent\'s report once all have finished. The tasks are shared out among the team\'s agents.',
      inputSchema: {
        type: 'object',
        properties: {
          team: { type: 'string', description: 'A build team\'s name, or all (the default): each team on the tasks it takes part in.' },
          task_ids: { type: 'array', items: { type: 'string' }, description: 'Default: every task.' },
          agents: { type: 'integer', description: 'How many agents each team gets, held within its min and max and to one per task at most. Default: its max.' },
        },
        additionalProperties: false,
      },
    })
    await $.tool.register({
      name: 'run_tests',
      isDeferred: false,
      description: 'Runs the project\'s test command and returns its exit code and the end of its output. With task_id, and a per-task command configured, runs that task\'s tests alone.',
      inputSchema: {
        type: 'object',
        properties: { task_id: { type: 'string' } },
        additionalProperties: false,
      },
    })
    await $.tool.register({
      name: 'mark',
      isDeferred: false,
      description: 'Records what the tests say of a task on the board the person follows: green, red or blocked, with a one-line note.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          verdict: { type: 'string', enum: ['green', 'red', 'blocked'] },
          note: { type: 'string' },
        },
        required: ['task_id', 'verdict'],
        additionalProperties: false,
      },
    })
    await $.tool.register({
      name: 'feedback',
      isDeferred: false,
      description: 'Wakes the agents that hold the given tasks with your message and returns their new reports once all have finished. One round of feedback counts against each task named.',
      inputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                team: { type: 'string', description: 'The build team at fault.' },
                task_ids: { type: 'array', items: { type: 'string' } },
                message: { type: 'string', description: 'What failed and what the spec says. No code of the other team.' },
              },
              required: ['team', 'task_ids', 'message'],
              additionalProperties: false,
            },
          },
        },
        required: ['items'],
        additionalProperties: false,
      },
    })
    await $.tool.register({
      name: 'escalate',
      isDeferred: false,
      description: 'Sends a question up to the design lead, who may ask the person, and returns the answer. For what the spec does not settle.',
      inputSchema: {
        type: 'object',
        properties: { question: { type: 'string', description: 'Self-contained: the task, what the spec says, the readings in conflict.' } },
        required: ['question'],
        additionalProperties: false,
      },
    })
    await $.tool.register({
      name: 'review',
      isDeferred: false,
      description: 'Starts the reviewers once the tests pass and returns once all have read, as long a call as a dispatch. What they find that takes a decision goes to the design lead, not to you; the quick fixes they ask for come back in the result, yours to have made.',
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'What was built, the rounds it took, what was left open.' },
          depth: { type: 'string', enum: ['full', 'light'], description: 'full (the default): each review team at its max. light, for a small change: each at its min.' },
        },
        required: ['summary'],
        additionalProperties: false,
      },
    })

    return next(e)
  })

  // The lead's tools are the main loop's alone, the orchestrator's its own.
  on('tool.offer', { tool: /^mcp__atelier__/ }, ($, e) => {
    const name = e.tool.replace('mcp__atelier__', '')
    const isLeads = ['focus', 'start', 'status', 'answer'].includes(name)

    return {
      isOffered: isLeads ? e.agentId === undefined : e.subagentType === 'atelier:orchestrator',
    }
  })

  // The model is offered the design teams alone; a run's agents are the
  // mod's to start, and each can still be woken with a message.
  on('agent.offer', { agent: /^atelier:/ }, ($, e) => ({
    isOffered: e.agentId !== undefined || teamsAt(config, 'design').some(team => 'atelier:' + agentName(team) === e.agent),
  }))

  on('command.run', { command: 'atelier' }, async ($, e) => {
    const [verb = '', ...rest] = e.args.trim().split(/\s+/)
    const now = await $.clock.now()
    const status = async (): Promise<string> =>
      statusText(await read($, enabledAtom), await read($, focusAtom), await read($, runAtom), await read($, designAtom), now)

    if (verb === 'on') {
      await loadConfig($)
      await registerAgents($)
      await update($, enabledAtom, () => true)
      await update($, briefedAtom, () => true)
      void publish($)

      return {
        text: IS_ON + '\n' + configBrief(),
        // The brief is the lead's from this message on.
        context: [leadBrief(config)],
      }
    }

    if (verb === 'off') {
      await update($, enabledAtom, () => false)
      await update($, briefedAtom, () => false)
      void publish($)

      return {
        text: 'atelier is off. A run under way goes on; /atelier stop stops it.',
        context: ['atelier is off: you are no longer the design lead, and the usual way of working is back.'],
      }
    }

    if (verb === 'board') {
      await refreshChanges($).catch(() => undefined)
      await publish($)
      const path = (await $.session.cwd()) + '/' + BOARD_PATH

      try {
        // Left running behind the shell, its output dropped, so the call does
        // not wait on a browser.
        await $.process.run(['sh', '-c', '(xdg-open "$1" || open "$1") >/dev/null 2>&1 &', 'sh', path])
      } catch {
        return { text: 'Could not start a browser. The board is at ' + path }
      }

      return { text: 'The board is at ' + path + ' and reloads by itself.' }
    }

    if (verb === 'focus') {
      const focus = focusOf(rest.join(' '))

      await update($, focusAtom, () => focus)
      void publish($)

      return { text: focus === null ? 'Subject cleared.' : 'Subject: ' + subjectOf(focus) }
    }

    if (verb === 'init') {
      const found = await scanProject($).catch(() => [])
      const source = template(found)
      const isForced = rest[0] === 'force'
      const isWritten = isForced ? true : (await $.fs.write(CONFIG_PATH, source, { ifVersion: 0 })).isSet
      const seen = found.length === 0
        ? 'No toolchain was recognised in this project'
        : 'Found here: ' + found.map(toolchain => placeOf(toolchain) + ' (' + toolchain.manifest + ')').join('; ')

      if (isForced) {
        await $.fs.write(CONFIG_PATH, source)
      }

      await $.fs.write(DIR + '/.gitignore', 'runs/\n', { ifVersion: 0 })
      await loadConfig($)
      await registerAgents($)

      return {
        text: isWritten
          ? [
              'Wrote ' + CONFIG_PATH + '. ' + seen + (found.length === 0 ? ': every key is at its default, and test.command is yours to set.' : '.'),
              ...problemLines(),
              ...(suite().length === 0 ? [] : [testsLine()]),
            ].join('\n')
          : CONFIG_PATH + ' is already there; it was left as it is. ' + seen + '. /atelier init force writes the file again from that.',
      }
    }

    if (verb === 'use' || verb === 'save') {
      const dir = await globalDir($)

      if (dir === null) {
        return { text: 'No home folder is known here, so there is nowhere to keep a global config.' }
      }

      const names = await globalNames($, dir)
      const key = 'use:' + (await repoKey($))
      const name = rest[0] === undefined || rest[0] === 'force' ? '' : rest[0]
      const listing = names.length === 0 ? 'There is no global config yet in ' + dir + '.' : 'Global configs in ' + dir + ': ' + names.join(', ') + '.'

      if (name !== '' && !GLOBAL_NAME.test(name)) {
        return { text: 'A global config\'s name is letters, digits, ".", "-" and "_": it is the name of a file in ' + dir + ', without .yml.' }
      }

      if (verb === 'use' && name === '') {
        const chosen = await chosenGlobal($)

        return {
          text: [
            listing,
            'This repository uses: ' + chosen + (names.includes(chosen) ? '' : chosen === 'default' ? ' (there is no default.yml: nothing is laid over what the project tells)' : ' (not there)') + '.',
            hasConfigFile ? 'This folder has its own ' + CONFIG_PATH + ', which is the whole of its config: no global one is laid over it.' : '',
            names.length === 0 ? '/atelier save <name> writes one, and this repository then uses it, worktrees included.' : '',
          ]
            .filter(line => line !== '')
            .join('\n'),
        }
      }

      if (verb === 'use') {
        if (name !== 'default' && !names.includes(name)) {
          return { text: 'There is no ' + dir + '/' + name + '.yml. ' + listing + ' /atelier save ' + name + ' writes it.' }
        }

        if (name === 'default') {
          await $.store.delete(key)
        } else {
          await $.store.set(key, name)
        }

        await loadConfig($)
        await registerAgents($)

        return {
          text:
            (hasConfigFile
              ? 'This repository now uses "' + name + '", in each worktree that has no ' + CONFIG_PATH + '. This folder has one, which stays the whole of its config.'
              : 'This repository now uses "' + name + '", in every worktree of it.') +
            '\n' +
            configBrief(),
        }
      }

      // save: what the project's file sets of the person's own, never its
      // paths or its tests, which would follow the file into every other
      // project; a starter where there is no file, or nothing of the kind in it.
      const target = name === '' ? 'default' : name
      const path = dir + '/' + target + '.yml'
      const own = await $.fs.read(CONFIG_PATH).catch(() => null)
      const kept = own === null ? null : portable(parseConfig(own).config)
      const source = kept ?? GLOBAL_TEMPLATE
      const isForced = rest.includes('force')
      const isWritten = isForced ? true : (await $.fs.write(path, source, { ifVersion: 0 })).isSet

      if (!isWritten) {
        return { text: path + ' is already there; it was left as it is. /atelier save ' + target + ' force writes over it.' }
      }

      if (isForced) {
        await $.fs.write(path, source)
      }

      if (target !== 'default') {
        await $.store.set(key, target)
      }

      await loadConfig($)
      await registerAgents($)

      return {
        text: [
          kept === null
            ? 'Wrote ' + path + ', a starter with every key commented out' +
              (own === null ? '' : ', since ' + CONFIG_PATH + ' sets no model, effort or agent count apart from the defaults') +
              ': set there what is yours.'
            : 'Saved to ' + path + ' the models, efforts and agent counts ' + CONFIG_PATH + ' sets apart from the defaults. Its paths, tests and prompts are not in it: they are read off each project.',
          target === 'default'
            ? 'default applies to every project that has no ' + CONFIG_PATH + ' and no config chosen with /atelier use.'
            : 'This repository now uses it, in each worktree that has no ' + CONFIG_PATH + '.',
        ].join('\n'),
      }
    }

    if (verb === 'reload') {
      await loadConfig($)
      await registerAgents($)

      return { text: configBrief() }
    }

    if (verb === 'stop') {
      const run = await read($, runAtom)

      if (run === null || run.phase === 'done' || run.phase === 'stopped') {
        return { text: 'No run is under way.' }
      }

      await mutate($, (current, at) => logged({ ...current, phase: 'stopped' }, at, 'stopped by the person'))

      // Free every call of the orchestrator that waits: it reads the stop.
      for (const [id, resolve] of [...reportWaiters]) {
        reportWaiters.delete(id)
        resolve({ status: 'stopped', text: '' })
      }

      for (const [id, resolve] of [...answerWaiters]) {
        answerWaiters.delete(id)
        resolve(STOPPED)
      }

      return { text: 'Run ' + run.id + ' is stopped. The orchestrator ends at its next tool call; an agent mid-task finishes its turn.' }
    }

    return { text: verb === '' || verb === 'status' ? await status() : USAGE }
  })

  // While atelier is on, each message of the person's carries where things
  // stand; the first after a compaction carries the whole brief again.
  on('prompt.submit', async ($, e, next) => {
    const from = e.origin?.kind
    const isFromPerson = from === 'composer' || from === 'bridge' || from === 'sdk'

    if (!isFromPerson || e.command !== undefined || e.isMeta || e.text.trim() === '') {
      return next(e)
    }

    if (!(await read($, enabledAtom))) {
      return next(e)
    }

    const isBriefed = await read($, briefedAtom)
    const note = isBriefed ? leadReminder(await read($, runAtom), await read($, focusAtom)) : leadBrief(config)

    if (!isBriefed) {
      await update($, briefedAtom, () => true)
    }

    return next({ ...e, context: [...(e.context ?? []), note] })
  })

  on('session.compact', async ($, e, next) => {
    const result = await next(e)

    if (e.agentId === undefined) {
      await update($, briefedAtom, () => false)
    }

    return result
  })

  on('tool.call', { tool: 'mcp__atelier__focus' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const title = text(input.title)

    if (title === '') {
      return { deny: 'focus needs a title.' }
    }

    const focus: Focus = { title, ref: text(input.ref) }

    await update($, focusAtom, () => focus)
    void publish($)

    return { result: 'The person now sees: ' + subjectOf(focus) }
  })

  on('tool.call', { tool: 'mcp__atelier__status' }, async $ => ({
    result: statusText(await read($, enabledAtom), await read($, focusAtom), await read($, runAtom), await read($, designAtom), await $.clock.now()),
  }))

  // Starting a run goes through the permission check as any tool that
  // writes does: the person sees the teams being launched.
  on('tool.run', { tool: 'mcp__atelier__start' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>

    if (e.agentId !== undefined) {
      return { deny: 'Only the design lead starts a run.' }
    }

    if (!(await read($, enabledAtom))) {
      return { deny: 'atelier is off in this session: the person turns it on with /atelier on.' }
    }

    const current = await read($, runAtom)

    if (current !== null && (current.phase === 'build' || current.phase === 'review')) {
      return { deny: 'Run ' + current.id + ' is still in its ' + current.phase + ' phase. Wait for it, or have the person stop it with /atelier stop.' }
    }

    const specPath = text(input.spec_path)
    let spec = ''

    try {
      spec = await $.fs.read(specPath)
    } catch {
      return { deny: 'Cannot read the spec at "' + specPath + '". Write it first, then start the run.' }
    }

    // A run reads the project's YAML as it starts.
    await loadConfig($)
    await registerAgents($)

    const parsed = tasksOf(input.tasks)

    if ('problem' in parsed) {
      return { deny: parsed.problem }
    }

    // A design team's min is how many of its agents a spec must have been through.
    const design = await read($, designAtom)
    const owed = teamsAt(config, 'design').find(team => design.filter(agent => agent.team === team.name && agent.status === 'done').length < team.min)

    if (owed !== undefined) {
      return { deny: 'This project wants at least ' + plural(owed.min, 'agent') + ' of the ' + owed.name + ' team to have read a spec before it is built (atelier:' + agentName(owed) + '). Dispatch them on ' + specPath + ', settle what they find with the person, then start the run.' }
    }

    const at = await $.clock.now()
    const slug = (specPath.split('/').at(-1) ?? 'run').replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40)
    const run: Run = {
      id: (slug === '' ? 'run' : slug) + '-' + Math.round(at).toString(36),
      specPath,
      startedAt: at,
      phase: 'build',
      maxRounds: config.maxRounds,
      tasks: parsed.tasks,
      workers: [],
      questions: [],
      log: [{ at, text: 'run started with ' + plural(parsed.tasks.length, 'task') }],
      tests: null,
      reviews: [],
      base: null,
    }

    // What the working tree holds now: the board shows what the run changes from here.
    await $.fs.write(DIR + '/.gitignore', 'runs/\n', { ifVersion: 0 }).catch(() => undefined)
    run.base = await snapshot($, run.id, '')
    changes = null
    changesOf = ''

    await update($, runAtom, () => run)
    await update($, designAtom, () => [])
    const brief = orchestratorBrief(run, spec, config)
    const started = await startAgent({
      type: 'atelier:orchestrator',
      description: 'atelier orchestrator (' + run.id + ')',
      prompt: brief,
    })
    const agentId = started.agentId

    if (agentId === undefined) {
      await mutate($, (held, now) => logged({ ...held, phase: 'stopped' }, now, 'the orchestrator did not start'))

      return { deny: 'The orchestrator did not start: ' + started.deny }
    }

    const given = await tell($, run.id, 'orchestrator', [['Instructions', orchestratorPrompt(config)], ['Message', brief]])

    await mutate($, (held, now) =>
      logged(
        {
          ...held,
          workers: [...held.workers, { id: agentId, team: 'orchestrator', stage: 'orchestrator', label: 'orchestrator', taskIds: [], status: 'running', startedAt: at, endedAt: null, runs: 1 }],
        },
        now,
        'orchestrator started',
        given,
      ),
    )

    return {
      result: [
        'Run ' + run.id + ' started on ' + plural(run.tasks.length, 'task') + ': an orchestrator is dispatching ' +
          teamsAt(config, 'build').map(team => team.name + ' (' + team.min + '-' + team.max + ')').join(', ') + '.',
        suite().length === 0 ? 'No test command is known (' + CONFIG_PATH + ', test.command): the orchestrator will ask for one.' : 'Tests: ' + suite().map(job => job.command).join(' ; '),
        configProblems.length === 0 ? '' : 'Problems in ' + CONFIG_PATH + ': ' + configProblems.join('; '),
        'It runs in the background. Tell the person it has started and that /atelier board opens the board, then end your turn: questions and the reviews will reach you as messages, each starting a turn of yours. Do not wait on the run or ask its status in a loop.',
      ]
        .filter(line => line !== '')
        .join('\n'),
    }
  })

  on('tool.call', { tool: 'mcp__atelier__answer' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const id = text(input.question_id)
    const answer = text(input.answer)
    const run = await read($, runAtom)
    const question = run?.questions.find(item => item.id === id)

    if (e.agentId !== undefined) {
      return { deny: 'Only the design lead answers a question.' }
    }

    if (question === undefined || answer === '') {
      return { deny: 'No question has the id "' + id + '", or the answer is empty. Open: ' + (run?.questions.filter(item => item.answer === null).map(item => item.id).join(', ') || 'none') + '.' }
    }

    await mutate($, (held, at) =>
      logged({ ...held, questions: held.questions.map(item => (item.id === id ? { ...item, answer } : item)) }, at, id + ' answered'),
    )

    const resolve = answerWaiters.get(id)

    if (resolve === undefined) {
      return { result: 'Recorded, but the orchestrator no longer waits on ' + id + ' (the run ended, or the mod was reloaded).' }
    }

    answerWaiters.delete(id)
    resolve(answer)

    return { result: 'Sent to the orchestrator, which goes on.' }
  })

  on('tool.call', { tool: 'mcp__atelier__dispatch' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const run = await runOf($, e.agentId)

    if (typeof run === 'string') {
      return { deny: run }
    }

    const build = teamsAt(config, 'build')
    const named = text(input.team) || 'all'
    const chosen = named === 'all' ? build : build.filter(team => team.name === named)
    const ids = texts(input.task_ids)
    const unknown = ids.filter(id => !run.tasks.some(task => task.id === id))

    if (unknown.length > 0 || chosen.length === 0) {
      return { deny: 'Unknown task or team. Tasks: ' + run.tasks.map(task => task.id).join(', ') + '; team: all, ' + build.map(team => team.name).join(', ') + '.' }
    }

    const tasks = ids.length === 0 ? run.tasks : run.tasks.filter(task => ids.includes(task.id))
    const asked = typeof input.agents === 'number' ? Math.round(input.agents) : undefined
    const spec = await readSpec($, run)
    const plans: { team: Team; label: string; tasks: readonly Task[] }[] = []
    const joined: Worker[] = []
    const full: string[] = []

    for (const team of chosen) {
      // A team named alone takes every task listed; under all, those it takes part in.
      const mine = named === 'all' ? tasks.filter(task => team.name in task.sides) : tasks
      const atWork = run.workers.filter(worker => worker.team === team.name && worker.status === 'running')
      // A call that comes again while its agents work starts no second agent
      // on a task: it waits on the one at work, within the team's max.
      const free = mine.filter(task => !atWork.some(worker => worker.taskIds.includes(task.id)))
      const count = Math.min(team.max - atWork.length, Math.max(team.min, Math.min(team.max, asked ?? team.max)))
      const taken = run.workers.filter(worker => worker.team === team.name).length

      joined.push(...atWork.filter(worker => worker.taskIds.some(id => mine.some(task => task.id === id))))

      if (free.length > 0 && count < 1) {
        full.push(team.name)
      } else if (free.length > 0) {
        plans.push(...shareOut(free, count).map((group, index) => ({ team, label: team.name + '-' + (taken + index + 1), tasks: group })))
      }
    }

    if (plans.length === 0 && joined.length === 0) {
      return {
        deny: full.length === 0 ? 'No team takes part in these tasks.' : 'The ' + full.join(', ') + ' team has its most agents at work: dispatch these tasks once one has reported.',
      }
    }

    const reports = await Promise.all([
      ...plans.map(plan => runWorker($, run, plan.team, plan.label, plan.tasks, workerBrief(run, spec, plan.team, plan.label, plan.tasks))),
      ...joined.map(async (worker): Promise<string> => {
        const waiting = awaited.get(worker.id)

        return waiting === undefined
          ? worker.label + ' (' + worker.taskIds.join(', ') + '): at work since an earlier call that no longer waits on it. No second agent was started: mcp__atelier__status shows when it has reported.'
          : reportBlock(worker.label, worker.taskIds, await held($, waiting)) + '\n(' + worker.label + ' was already at work when this call came: no second agent was started.)'
      }),
    ])

    return { result: reports.join('\n\n') }
  })

  on('tool.call', { tool: 'mcp__atelier__feedback' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const run = await runOf($, e.agentId)

    if (typeof run === 'string') {
      return { deny: run }
    }

    const build = teamsAt(config, 'build')
    const items = (Array.isArray(input.items) ? input.items : []).map(item => {
      const fields = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>

      return {
        team: build.find(team => team.name === text(fields.team)),
        ids: texts(fields.task_ids).filter(id => run.tasks.some(task => task.id === id)),
        message: text(fields.message),
      }
    })

    if (items.length === 0 || items.some(item => item.team === undefined || item.ids.length === 0 || item.message === '')) {
      return { deny: 'Each item needs a build team (' + build.map(team => team.name).join(', ') + '), task ids of this run and a message.' }
    }

    const named = [...new Set(items.flatMap(item => item.ids))]
    // The review's quick fixes get one round more than the build had.
    const isReviewed = run.phase === 'review'
    const most = run.maxRounds + (isReviewed ? 1 : 0)
    const spent = named.filter(id => (run.tasks.find(task => task.id === id)?.rounds ?? 0) >= most)

    if (spent.length > 0) {
      return {
        deny:
          spent.join(', ') + ' used ' + plural(most, 'round') + ' of feedback, the most a task gets. ' +
          (isReviewed ? 'Leave what is left to fix there to the design lead: say so in your final report.' : 'Escalate, then mark the task blocked if the answer does not unblock it.'),
      }
    }

    await mutate($, held => withTasks(held, named, task => ({ ...task, rounds: task.rounds + 1 })))

    const spec = await readSpec($, run)
    let made = 0
    const reports = await Promise.all(
      items.flatMap(item => {
        const team = item.team

        if (team === undefined) {
          return []
        }

        // The agent that last held each task, and the tasks it is woken for.
        const holders = new Map<string, string[]>()
        const orphans: string[] = []

        for (const id of item.ids) {
          const holder = run.workers.findLast(worker => worker.team === team.name && worker.taskIds.includes(id))

          if (holder === undefined) {
            orphans.push(id)
          } else {
            holders.set(holder.id, [...(holders.get(holder.id) ?? []), id])
          }
        }

        const fresh = async (ids: readonly string[]): Promise<string> => {
          made += 1

          const tasks = run.tasks.filter(task => ids.includes(task.id))
          const label = team.name + '-' + (run.workers.filter(worker => worker.team === team.name).length + made)

          return runWorker(
            $,
            run,
            team,
            label,
            tasks,
            workerBrief(run, spec, team, label, tasks) + '\n\n---\n\nAnother agent already worked on these tasks; its files are in place. The orchestrator asks for this fix:\n\n' + item.message,
          )
        }

        const woken = [...holders].map(async ([agentId, ids]): Promise<string> => {
          const label = run.workers.find(worker => worker.id === agentId)?.label ?? agentId
          const waiting = waitReport($, agentId)
          const said = 'From the orchestrator, on ' + ids.join(', ') + ':\n\n' + item.message + '\n\nFix it, then report again as before.'
          const isDelivered = await wake(agentId, said)

          if (!isDelivered) {
            reportWaiters.delete(agentId)
            awaited.delete(agentId)

            // An agent that cannot be woken is replaced by a new one.
            return fresh(ids)
          }

          const given = await tell($, run.id, label, [['Message', said]])

          await mutate($, (held, at) =>
            logged(
              {
                ...withSide(held, team.name, ids, 'working'),
                workers: held.workers.map(worker => (worker.id === agentId ? { ...worker, status: 'running', endedAt: null, runs: worker.runs + 1 } : worker)),
              },
              at,
              'feedback to ' + label + ' on ' + ids.join(', '),
              given,
            ),
          )

          const report = await held($, waiting)

          await mutate($, current => withSide(current, team.name, ids, sideAfter(report)))

          return reportBlock(label, ids, report)
        })

        return orphans.length === 0 ? woken : [...woken, fresh(orphans)]
      }),
    )

    return { result: reports.join('\n\n') }
  })

  on('tool.call', { tool: 'mcp__atelier__run_tests' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const run = await runOf($, e.agentId)

    if (typeof run === 'string') {
      return { deny: run }
    }

    const task = run.tasks.find(item => item.id === text(input.task_id))
    const scoped = task === undefined ? null : testsOf(task)
    const jobs = scoped ?? suite()

    if (jobs.length === 0) {
      return { result: 'No test command is known for this project (' + CONFIG_PATH + ', test.command). Ask which command runs the tests with mcp__atelier__escalate; the lead can have it written to that file, which is read again at each run.' }
    }

    await mutate($, (held, at) => logged(held, at, 'running: ' + jobs.map(job => job.command).join(' ; ')))

    // One after the other: two suites at once may fight over a build folder or a port.
    const ran: { command: string; exitCode: number | null; output: string }[] = []

    for (const job of jobs) {
      try {
        const done = await $.process.run(['sh', '-c', job.command], { timeoutMs: config.test.timeoutSeconds * 1000 })

        ran.push({ command: job.command, exitCode: done.exitCode, output: [done.stdout, done.stderr].filter(part => part.trim() !== '').join('\n') })
      } catch (error) {
        ran.push({ command: job.command, exitCode: null, output: 'The command did not finish within ' + config.test.timeoutSeconds + ' s, or could not start: ' + (error instanceof Error ? error.message : String(error)) })
      }
    }

    const failed = ran.find(one => one.exitCode !== 0)
    const exitCode = failed === undefined ? 0 : failed.exitCode
    // A green suite settles every task it ran; a red one is the
    // orchestrator's to read, task by task.
    const settled = scoped !== null && task !== undefined ? [task.id] : exitCode === 0 ? run.tasks.map(item => item.id) : []
    const verdict: Verdict = exitCode === 0 ? 'green' : 'red'

    await mutate($, (held, at) =>
      logged(
        { ...withTasks(held, settled, item => ({ ...item, verdict })), tests: { at, command: ran.map(one => one.command).join(' ; '), exitCode, taskId: scoped !== null && task !== undefined ? task.id : null } },
        at,
        'tests ' + (exitCode === 0 ? 'passed' : exitCode === null ? 'did not finish' : 'failed (exit ' + exitCode + ')'),
      ),
    )

    return {
      result: [
        exitCode === 0
          ? (scoped !== null && task !== undefined ? task.id + ' is marked green.' : 'Every task is marked green.')
          : scoped !== null && task !== undefined
            ? task.id + ' is marked red.'
            : 'Mark each task red or green with mcp__atelier__mark from what follows.',
        ...ran.flatMap(one => ['', 'Command: ' + one.command, 'Exit code: ' + (one.exitCode ?? 'none'), '', tail(one.output, Math.round(12_000 / ran.length))]),
      ].join('\n'),
    }
  })

  on('tool.call', { tool: 'mcp__atelier__mark' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const run = await runOf($, e.agentId)

    if (typeof run === 'string') {
      return { deny: run }
    }

    const id = text(input.task_id)
    const verdict = text(input.verdict)

    if (!run.tasks.some(task => task.id === id) || (verdict !== 'green' && verdict !== 'red' && verdict !== 'blocked')) {
      return { deny: 'mark needs a task of this run (' + run.tasks.map(task => task.id).join(', ') + ') and a verdict: green, red or blocked.' }
    }

    await mutate($, (held, at) =>
      logged(withTasks(held, [id], task => ({ ...task, verdict, note: text(input.note) })), at, id + ' marked ' + verdict),
    )

    return { result: id + ' is ' + verdict + ' on the board.' }
  })

  on('tool.call', { tool: 'mcp__atelier__escalate' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const run = await runOf($, e.agentId)

    if (typeof run === 'string') {
      return { deny: run }
    }

    const question = text(input.question)

    if (question === '') {
      return { deny: 'escalate needs a question.' }
    }

    const id = 'q' + (run.questions.length + 1)
    const answered = new Promise<string>(resolve => answerWaiters.set(id, resolve))

    const asked = 'The orchestrator of run ' + run.id + ' has a question (' + id + ') and waits on the answer:\n\n' + question + '\n\nAnswer it yourself only if the spec or the person already settled it; otherwise ask the person. Then call mcp__atelier__answer with question_id "' + id + '".'
    const given = await tell($, run.id, id, [['Message to the design lead', asked]])

    await mutate($, (held, at) =>
      logged({ ...held, questions: [...held.questions, { id, text: question, askedAt: at, answer: null }] }, at, id + ' asked: ' + question.slice(0, 120), given),
    )

    // A turn of the lead's own, once the session is idle; the orchestrator
    // waits on the answer meanwhile.
    outbox.push(asked)

    return { result: 'Answer to ' + id + ': ' + (await held($, answered)) }
  })

  on('tool.call', { tool: 'mcp__atelier__review' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const run = await runOf($, e.agentId)

    if (typeof run === 'string') {
      return { deny: run }
    }

    if (run.phase !== 'build') {
      return { deny: 'The review of this run has already started.' }
    }

    const summary = text(input.summary)
    const isLight = text(input.depth) === 'light'
    const spec = await readSpec($, run)
    // One agent per angle of a team, or as many as its bound where it has none.
    const plans = teamsAt(config, 'review').flatMap(team => {
      const count = isLight ? team.min : team.max

      return team.angles.length > 0
        ? team.angles.slice(0, count).map((angle): { team: Team; angle: Angle | null; label: string } => ({ team, angle, label: team.name + ':' + angle.name }))
        : Array.from({ length: count }, (_, index) => ({ team, angle: null, label: team.name + (count > 1 ? '-' + (index + 1) : '') }))
    })

    await mutate($, (held, at) => logged({ ...held, phase: plans.length === 0 ? 'done' : 'review' }, at, (isLight ? 'light' : 'full') + ' review started'))

    if (plans.length === 0) {
      return { result: 'No review team runs at this depth. End now with your final report: it goes to the design lead.' }
    }

    // Started as the main conversation's own agents. Each sorts its report in
    // two: the quick fixes are this call's to return, the rest is the lead's.
    const reading = await Promise.all(
      plans.map(async plan => {
        const brief = reviewerBrief(run, spec, plan.angle, summary)
        const started = await startAgent({
          type: 'atelier:' + agentName(plan.team),
          description: 'atelier ' + plan.label + ' (' + run.id + ')',
          prompt: brief,
        })
        const agentId = started.agentId
        const waiting = agentId === undefined ? undefined : waitReport($, agentId)
        const given = agentId === undefined ? undefined : await tell($, run.id, plan.label, [['Instructions', teamPrompt(plan.team)], ['Message', brief]])

        await mutate($, (held, at) =>
          agentId === undefined
            ? logged({ ...held, reviews: [...held.reviews, { label: plan.label, status: 'failed', text: 'did not start: ' + started.deny }] }, at, plan.label + ' did not start')
            : logged({ ...held, workers: [...held.workers, { id: agentId, team: plan.team.name, stage: 'review', label: plan.label, taskIds: [], status: 'running', startedAt: at, endedAt: null, runs: 1 }] }, at, plan.label + ' started', given),
        )

        return agentId === undefined || waiting === undefined ? null : { agentId, label: plan.label, waiting }
      }),
    )

    await Promise.all(
      reading.map(async reviewer => {
        if (reviewer === null || (await held($, reviewer.waiting)).status !== 'timeout') {
          return
        }

        // A reviewer that does not report in time holds nobody up: it is read as silent.
        await mutate($, (current, at) =>
          logged(
            {
              ...current,
              workers: current.workers.map(worker => (worker.id === reviewer.agentId ? { ...worker, status: 'failed', endedAt: at } : worker)),
              reviews: [...current.reviews, { label: reviewer.label, status: 'timeout', text: '' }],
            },
            at,
            reviewer.label + ' did not report in ' + config.agentTimeoutMinutes + ' minutes',
          ),
        )
      }),
    )

    const reviewed = await runNow($)

    if (reviewed === null || reviewed.id !== run.id || reviewed.phase !== 'review') {
      return { result: STOPPED }
    }

    const fixes = quickFixes(reviewed)
    const count = plural(plans.length, 'reviewer')

    // With no quick fix to make, or nobody left to have them made, the reviews are the lead's at once.
    if (fixes.length === 0 || !reviewed.workers.some(worker => worker.stage === 'orchestrator' && worker.status === 'running')) {
      await deliverReviews($)

      return { result: count + ' read the result and asked for no quick fix; their reports went to the design lead. End now with your final report: what was built, the rounds it took, what is left open.' }
    }

    const asked = [
      count + ' read the result. What takes a decision is kept for the design lead; what follows are the quick fixes they ask for, yours to have made. Send each to the team it belongs to with mcp__atelier__feedback (the review gives each task one round more), run the tests again, then end with your final report: each quick fix as made or left, with why. It goes to the design lead with the reviews.',
      ...fixes.map(part => '### ' + part.label + '\n\n' + tail(part.quick, 8000)),
    ].join('\n\n')
    const given = await tell($, run.id, 'quick-fixes', [['Quick fixes for the orchestrator', asked]])

    await mutate($, (current, at) => logged(current, at, 'quick fixes of ' + fixes.map(part => part.label).join(', ') + ' handed to the orchestrator', given))

    return { result: asked }
  })

  // A report of the run's agents never goes where the engine would send it:
  // a build team's goes to the orchestrator's waiting call, and so does a
  // reviewer's, to be sorted: its quick fixes for the orchestrator, the rest
  // kept for the lead's one message. The orchestrator's own goes to the lead,
  // inside that message when it ends on the quick fixes of the review.
  on('agent.report', async ($, e, next) => {
    const run = await read($, runAtom)
    const worker = run?.workers.find(item => item.id === e.agentId)
    const status = e.status === 'completed' ? 'done' : e.status === 'failed' ? 'failed' : 'stopped'

    if (run === null || worker === undefined) {
      const design = await read($, designAtom)

      if (design.some(agent => agent.id === e.agentId)) {
        const at = await $.clock.now()

        await update($, designAtom, list => list.map(agent => (agent.id === e.agentId ? { ...agent, status, endedAt: at } : agent)))
        void publish($)
      }

      return next(e)
    }

    const said = e.text.trim() === '' ? undefined : await tell($, run.id, worker.label + '-report', [['Report of ' + worker.label, e.text]])

    await mutate($, (held, at) =>
      logged(
        {
          ...held,
          workers: held.workers.map(item => (item.id === e.agentId ? { ...item, status, endedAt: at } : item)),
          // A report that comes after its reviewer was given up on takes the place of the silence.
          reviews:
            worker.stage === 'review'
              ? [...held.reviews.filter(review => !(review.label === worker.label && review.status === 'timeout')), { label: worker.label, status: e.status, text: e.text }]
              : held.reviews,
          // An orchestrator that ends before the review leaves the run with nobody to drive it.
          phase: worker.stage === 'orchestrator' && held.phase === 'build' ? 'stopped' : held.phase,
        },
        at,
        worker.label + ' ' + (e.status === 'completed' ? 'reported' : e.status),
        said,
      ),
    )

    // An agent that ends has usually left files behind it.
    void refreshChanges($).catch(() => undefined)

    if (worker.stage === 'orchestrator') {
      // Ended on the review's quick fixes: its report on them goes with the reviews.
      return run.phase === 'review' && (await deliverReviews($, e.text)) ? { consumed: 'atelier hands this report to the design lead with the reviews' } : next(e)
    }

    const resolve = reportWaiters.get(e.agentId)

    if (resolve !== undefined) {
      reportWaiters.delete(e.agentId)
      resolve({ status: e.status, text: e.text })
    }

    if (worker.stage === 'review') {
      // No review call waits on it (the mod was reloaded meanwhile): the reviews go to the lead as they are.
      if (resolve === undefined && worker.status === 'running') {
        await deliverReviews($)
      }

      return { consumed: 'atelier hands the reviews to the design lead in one message' }
    }

    return { consumed: 'atelier hands this report to the orchestrator of the run' }
  }).catch(($, e, next) => next(e))

  // An agent of a design team the lead dispatched: held to its team's max at
  // once, and shown on the board while it reads.
  on('agent.spawn', { subagentType: /^atelier:/ }, async ($, e, next) => {
    const team = teamsAt(config, 'design').find(item => 'atelier:' + agentName(item) === e.subagentType)

    if (team === undefined) {
      return next(e)
    }

    const design = await read($, designAtom)

    if (design.filter(agent => agent.team === team.name && agent.status === 'running').length >= team.max) {
      return { deny: 'atelier: ' + plural(team.max, 'agent') + ' of the ' + team.name + ' team at once is this project\'s most. Wait for one to report.' }
    }

    const started = await next(e)
    const agentId = started.agentId

    if (agentId !== undefined) {
      const at = await $.clock.now()
      const agent: Worker = { id: agentId, team: team.name, stage: 'design', label: e.description || agentName(team), taskIds: [], status: 'running', startedAt: at, endedAt: null, runs: 1 }

      await update($, designAtom, list => [...list, agent].slice(-20))
      void publish($)
    }

    return started
  })

  // The teams are kept apart by what they can say, not by what they can read:
  // every file is open to all. Each writes its own files alone, and none
  // writes the run's records. A shell command is not judged here.
  on('tool.call', { tool: /^(Edit|Write|NotebookEdit)$/ }, async ($, e, next) => {
    if (e.agentId === undefined) {
      return next(e)
    }

    const held = await crewOf($, e.agentId)

    if (held === null) {
      return next(e)
    }

    const input = e as unknown as Record<string, unknown>
    const named = text(input.file_path) || text(input.notebook_path)
    const path = named === '' ? null : await projectPath($, named)

    if (path === null) {
      return next(e)
    }

    if (path === RUNS || path.startsWith(RUNS + '/')) {
      return { deny: 'atelier: the run\'s records are not yours to write.' }
    }

    const owner = ownerOf(path, zonesOf(held.run))

    return owner !== null && owner !== held.team.name
      ? { deny: 'atelier: ' + path + ' belongs to the ' + owner + ', and you write your own team\'s files alone. Say in your report what you think is wrong there.' }
      : next(e)
  }).catch(($, e, next) =>
    next.called || e.agentId === undefined ? next(e) : { deny: 'atelier: the path guard failed, so the call is refused.' },
  )

  // Nor does any agent of a run message anyone.
  on('session.send', async ($, e, next) => {
    if (e.agentId === undefined) {
      return next(e)
    }

    const run = await read($, runAtom)
    const stage = run?.workers.find(worker => worker.id === e.agentId)?.stage

    return stage === 'build' || stage === 'review'
      ? { isDelivered: false as const, reason: 'atelier: agents of a run do not message each other. Put what you have to say in your report.' }
      : next(e)
  }).catch(($, e, next) =>
    next.called || e.agentId === undefined ? next(e) : { isDelivered: false as const, reason: 'atelier: the message guard failed, so nothing was sent.' },
  )

  // The band above the prompt: who the person is talking to, on what, and
  // how far along it is. Reading the atoms here draws it again at each change.
  // The row of one of the mod's tool calls shows its input in short; the
  // full view (ctrl+o, --verbose) shows all of it.
  on('ui.render', { component: 'ToolUse' }, ($, e, next) =>
    String(e.props.tool).startsWith('mcp__atelier__') && e.props.isExpanded !== true
      ? next({ ...e, props: { ...e.props, input: briefInput(e.props.input) } })
      : next(e),
  )

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || !(await read($, enabledAtom))) {
      return next(e)
    }

    const run = await read($, runAtom)
    const focus = await read($, focusAtom)
    const design = await read($, designAtom)
    const { Box, Text } = $.ui.resolve(e)
    const now = STEPS.indexOf(stepOf(run))
    const isStopped = run?.phase === 'stopped'
    const isOver = run?.phase === 'done'
    const tasks = run?.tasks ?? []
    const green = tasks.filter(task => task.verdict === 'green').length
    const failing = tasks.filter(task => columnOf(task) === 'failing').length
    const blocked = tasks.filter(task => task.verdict === 'blocked').length
    const running = run?.workers.filter(worker => worker.status === 'running' && worker.stage !== 'orchestrator').length ?? 0
    const reading = design.filter(agent => agent.status === 'running').length
    const waiting = run?.questions.filter(question => question.answer === null).length ?? 0
    const filled = tasks.length === 0 ? 0 : Math.round((10 * green) / tasks.length)

    return (
      <Box flexDirection="column">
        <Text wrap="truncate-end">
          <Text color="claude" inverse bold>
            {' ATELIER '}
          </Text>
          <Text color="claude" bold>
            {' design lead'}
          </Text>
          <Text dimColor>{' · '}</Text>
          {focus === null ? <Text dimColor>no subject yet</Text> : <Text bold>{subjectOf(focus)}</Text>}
        </Text>
        <Text wrap="truncate-end">
          {STEPS.map((step, index) => (
            <Text key={step}>
              {index > 0 && <Text dimColor>{' ─ '}</Text>}
              {index < now || isOver ? (
                <Text color="success">{'✓ ' + step}</Text>
              ) : index > now ? (
                <Text dimColor>{'○ ' + step}</Text>
              ) : isStopped ? (
                <Text color="error" bold>{'■ ' + step + ' (stopped)'}</Text>
              ) : (
                <Text color="claude" bold>{'● ' + step}</Text>
              )}
            </Text>
          ))}
          {run !== null && (
            <Text>
              <Text dimColor>{'   '}</Text>
              <Text color="success">{'▰'.repeat(filled)}</Text>
              <Text dimColor>{'▱'.repeat(10 - filled) + ' ' + green + '/' + tasks.length + ' green'}</Text>
              {failing > 0 && <Text color="error">{' · ' + failing + ' failing'}</Text>}
              {blocked > 0 && <Text color="warning">{' · ' + blocked + ' blocked'}</Text>}
              {running > 0 && <Text dimColor>{' · ' + plural(running, 'agent') + ' at work'}</Text>}
            </Text>
          )}
          {reading > 0 && <Text dimColor>{' · ' + plural(reading, 'agent') + ' on the design'}</Text>}
          {waiting > 0 && <Text color="warning" bold>{' · ' + plural(waiting, 'question') + ' for you'}</Text>}
        </Text>
      </Box>
    )
  })
}
