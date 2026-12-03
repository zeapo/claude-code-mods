import { atom, read, update } from 'claude-code'
import type { Hook, Register } from 'claude-code'

import type { Focus, Review, Run, Side, Task, Verdict, Worker } from '../types'
import { STEPS, ago, columnOf, renderBoard, stepOf } from './board'
import { DEFAULT_CONFIG, agentName, parseConfig, teamsAt, template } from './config'
import type { Angle, Config, Team } from './config'
import { detect, isRead, isSkipped } from './detect'
import type { Toolchain } from './detect'
import { ownerOf, relativeTo } from './globs'
import type { Zone } from './globs'
import { leadBrief, leadReminder, orchestratorBrief, orchestratorPrompt, reviewerBrief, teamPrompt, testersOf, workerBrief } from './prompts'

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
// What the last scan of the project found: its config where it has no file.
let detected: Toolchain[] = []
let writes: Promise<void> = Promise.resolve()
let isIgnoreWritten = false

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(text).filter(item => item !== '') : []

const tail = (value: string, limit: number): string =>
  value.length <= limit ? value : '[' + (value.length - limit) + ' characters cut]\n' + value.slice(-limit)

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
const loadConfig = async ($: Api, isScanning = true): Promise<void> => {
  let source: string | null = null

  try {
    source = await $.fs.read(CONFIG_PATH)
  } catch {
    source = null
  }

  hasConfigFile = source !== null

  if (source === null && !isScanning) {
    config = DEFAULT_CONFIG
    configProblems = []

    return
  }

  if (source === null) {
    detected = await scanProject($).catch(() => [])
    source = template(detected)
  }

  const parsed = parseConfig(source)
  config = parsed.config
  configProblems = parsed.problems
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
      const html = renderBoard({
        run,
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

const logged = (run: Run, at: number, line: string): Run => ({
  ...run,
  log: [...run.log, { at, text: line }].slice(-200),
})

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

  return new Promise<Report>(resolve => {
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

const statusText = (isEnabled: boolean, focus: Focus | null, run: Run | null, design: readonly Worker[], now: number): string => {
  const lines = [
    'atelier is ' + (isEnabled ? 'on: the main loop is the design lead.' : 'off. /atelier on turns it on for this session.'),
    'Subject: ' + (focus === null ? 'none set' : subjectOf(focus)),
    'Config: ' +
      (hasConfigFile
        ? CONFIG_PATH
        : detected.length === 0
          ? 'defaults: no toolchain was recognised here (/atelier init writes ' + CONFIG_PATH + ' to fill in)'
          : 'read off this project: ' + detected.map(placeOf).join('; ') + ' (/atelier init writes it to ' + CONFIG_PATH + ')') +
      (configProblems.length === 0 ? '' : '\n' + configProblems.map(problem => '  problem: ' + problem).join('\n')),
    'Tests: ' + (suite().length === 0 ? 'no command known (test.command in ' + CONFIG_PATH + ')' : suite().map(job => job.command).join(' ; ')),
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
        (task.rounds > 0 ? ', round ' + task.rounds + '/' + run.maxRounds : '') + ')' + (task.note === '' ? '' : ' - ' + task.note),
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
  'Usage: /atelier on | off | status | board | focus [#ref] [title] | init | reload | stop',
  '  on      the main loop becomes the design lead for this session',
  '  board   opens the run\'s board in the browser',
  '  focus   sets what the band shows as the subject; alone, clears it',
  '  init    writes ' + CONFIG_PATH + ' from the toolchains found in the project; init force writes it again',
  '  reload  reads ' + CONFIG_PATH + ' again',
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

  await mutate($, (held, at) =>
    logged(
      {
        ...withSide(held, team.name, ids, 'working'),
        workers: [...held.workers, { id: agentId, team: team.name, stage: 'build', label, taskIds: ids, status: 'running', startedAt: at, endedAt: null, runs: 1 }],
      },
      at,
      label + ' started on ' + ids.join(', '),
    ),
  )

  const report = await waiting

  await mutate($, held => withSide(held, team.name, ids, sideAfter(report)))

  return reportBlock(label, ids, report)
}

/** Hands the lead every review in one message, once the last is in. */
const deliverReviews = async ($: Api): Promise<void> => {
  const run = await read($, runAtom)

  if (run === null || run.phase !== 'review' || run.workers.some(worker => worker.stage === 'review' && worker.status === 'running')) {
    return
  }

  const body = run.reviews.map((review: Review) => '## ' + review.label + ' (' + review.status + ')\n\n' + review.text).join('\n\n')
  const path = RUNS + '/' + run.id + '/review.md'

  await mutate($, (held, at) => logged({ ...held, phase: 'done' }, at, 'reviews delivered to the lead'))
  await $.fs.write(path, '# Reviews of run ' + run.id + '\n\n' + body + '\n').catch(() => undefined)
  outbox.push('Run ' + run.id + ' is built and its tests pass. The reviewers\' reports follow (also in ' + path + '). Go through them with the person: what to fix, what to leave.\n\n' + tail(body, 40_000))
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
      argumentHint: '[on|off|status|board|focus|init|reload|stop]',
    })
    // A session with atelier off does not go through the project's files.
    await loadConfig($, await read($, enabledAtom))
    await registerAgents($)
    // The one place agents are started and the lead is written to: see drain.
    $.clock.every(250, () => {
      void drain($)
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
      description: 'Starts an atelier run from a spec the person has agreed to: an orchestrator dispatches implementers and testers on the tasks, runs the tests, sends each team what failed and, once they pass, starts the reviewers. Returns as soon as the run has started; it goes on in the background.',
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
      description: 'Starts the reviewers once the tests pass. Their reports go to the design lead, not to you: end with your final report after this call.',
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
        text: await status(),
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
              'Wrote ' + CONFIG_PATH + ', and ' + DIR + '/.gitignore, which keeps runs/ out of git.',
              seen + (found.length === 0 ? ': every key is at its default, and test.command is yours to set.' : '.'),
              await status(),
            ].join('\n')
          : CONFIG_PATH + ' is already there; it was left as it is. ' + seen + '. /atelier init force writes the file again from that.',
      }
    }

    if (verb === 'reload') {
      await loadConfig($)
      await registerAgents($)

      return { text: await status() }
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
    }

    await update($, runAtom, () => run)
    await update($, designAtom, () => [])
    const started = await startAgent({
      type: 'atelier:orchestrator',
      description: 'atelier orchestrator (' + run.id + ')',
      prompt: orchestratorBrief(run, spec, config),
    })
    const agentId = started.agentId

    if (agentId === undefined) {
      await mutate($, (held, now) => logged({ ...held, phase: 'stopped' }, now, 'the orchestrator did not start'))

      return { deny: 'The orchestrator did not start: ' + started.deny }
    }

    await mutate($, held => ({
      ...held,
      workers: [...held.workers, { id: agentId, team: 'orchestrator', stage: 'orchestrator', label: 'orchestrator', taskIds: [], status: 'running', startedAt: at, endedAt: null, runs: 1 }],
    }))

    return {
      result: [
        'Run ' + run.id + ' started on ' + plural(run.tasks.length, 'task') + ': an orchestrator is dispatching ' +
          teamsAt(config, 'build').map(team => team.name + ' (' + team.min + '-' + team.max + ')').join(', ') + '.',
        suite().length === 0 ? 'No test command is known (' + CONFIG_PATH + ', test.command): the orchestrator will ask for one.' : 'Tests: ' + suite().map(job => job.command).join(' ; '),
        configProblems.length === 0 ? '' : 'Problems in ' + CONFIG_PATH + ': ' + configProblems.join('; '),
        'It runs in the background. Tell the person it has started and that /atelier board opens the board; questions and the reviews will reach you as messages.',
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
    const plans = chosen.flatMap(team => {
      // A team named alone takes every task listed; under all, those it takes part in.
      const mine = named === 'all' ? tasks.filter(task => team.name in task.sides) : tasks
      const count = Math.max(team.min, Math.min(team.max, asked ?? team.max))
      const taken = run.workers.filter(worker => worker.team === team.name).length

      return mine.length === 0
        ? []
        : shareOut(mine, count).map((group, index) => ({ team, label: team.name + '-' + (taken + index + 1), tasks: group }))
    })

    if (plans.length === 0) {
      return { deny: 'No team takes part in these tasks.' }
    }

    const reports = await Promise.all(
      plans.map(plan => runWorker($, run, plan.team, plan.label, plan.tasks, workerBrief(run, spec, plan.team, plan.label, plan.tasks))),
    )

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
    const spent = named.filter(id => (run.tasks.find(task => task.id === id)?.rounds ?? 0) >= run.maxRounds)

    if (spent.length > 0) {
      return { deny: spent.join(', ') + ' used ' + plural(run.maxRounds, 'round') + ' of feedback, the most a task gets. Escalate, then mark the task blocked if the answer does not unblock it.' }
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
          const isDelivered = await wake(agentId, 'From the orchestrator, on ' + ids.join(', ') + ':\n\n' + item.message + '\n\nFix it, then report again as before.')

          if (!isDelivered) {
            reportWaiters.delete(agentId)

            // An agent that cannot be woken is replaced by a new one.
            return fresh(ids)
          }

          await mutate($, (held, at) =>
            logged(
              {
                ...withSide(held, team.name, ids, 'working'),
                workers: held.workers.map(worker => (worker.id === agentId ? { ...worker, status: 'running', endedAt: null, runs: worker.runs + 1 } : worker)),
              },
              at,
              'feedback to ' + label + ' on ' + ids.join(', '),
            ),
          )

          const report = await waiting

          await mutate($, held => withSide(held, team.name, ids, sideAfter(report)))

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

    await mutate($, (held, at) =>
      logged({ ...held, questions: [...held.questions, { id, text: question, askedAt: at, answer: null }] }, at, id + ' asked: ' + question.slice(0, 120)),
    )

    // A turn of the lead's own, once the session is idle; the orchestrator
    // waits on the answer meanwhile.
    outbox.push('The orchestrator of run ' + run.id + ' has a question (' + id + ') and waits on the answer:\n\n' + question + '\n\nAnswer it yourself only if the spec or the person already settled it; otherwise ask the person. Then call mcp__atelier__answer with question_id "' + id + '".')

    return { result: 'Answer to ' + id + ': ' + (await answered) }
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

    // Started as the main conversation's own agents: their reports are the
    // lead's, gathered into one message.
    await Promise.all(
      plans.map(async plan => {
        const started = await startAgent({
          type: 'atelier:' + agentName(plan.team),
          description: 'atelier ' + plan.label + ' (' + run.id + ')',
          prompt: reviewerBrief(run, spec, plan.angle, summary),
        })
        const agentId = started.agentId

        await mutate($, (held, at) =>
          agentId === undefined
            ? logged({ ...held, reviews: [...held.reviews, { label: plan.label, status: 'failed', text: 'did not start: ' + started.deny }] }, at, plan.label + ' did not start')
            : logged({ ...held, workers: [...held.workers, { id: agentId, team: plan.team.name, stage: 'review', label: plan.label, taskIds: [], status: 'running', startedAt: at, endedAt: null, runs: 1 }] }, at, plan.label + ' started'),
        )
      }),
    )
    // Reviewers that all failed to start leave nothing to wait for.
    await deliverReviews($)

    return {
      result: plans.length === 0
        ? 'No review team runs at this depth. End now with your final report: it goes to the design lead.'
        : plural(plans.length, 'reviewer') + ' started; their reports go to the design lead. End now with your final report: what was built, the rounds it took, what is left open.',
    }
  })

  // A report of the run's agents never goes where the engine would send it:
  // a build team's goes to the orchestrator's waiting call, a reviewer's is
  // kept for the lead's one message. The orchestrator's own goes to the lead.
  on('agent.report', async ($, e, next) => {
    const run = await read($, runAtom)
    const worker = run?.workers.find(item => item.id === e.agentId)
    const status = e.status === 'completed' ? 'done' : e.status === 'failed' ? 'failed' : 'stopped'

    if (worker === undefined) {
      const design = await read($, designAtom)

      if (design.some(agent => agent.id === e.agentId)) {
        const at = await $.clock.now()

        await update($, designAtom, list => list.map(agent => (agent.id === e.agentId ? { ...agent, status, endedAt: at } : agent)))
        void publish($)
      }

      return next(e)
    }

    await mutate($, (held, at) =>
      logged(
        {
          ...held,
          workers: held.workers.map(item => (item.id === e.agentId ? { ...item, status, endedAt: at } : item)),
          reviews: worker.stage === 'review' ? [...held.reviews, { label: worker.label, status: e.status, text: e.text }] : held.reviews,
          // An orchestrator that ends before the review leaves the run with nobody to drive it.
          phase: worker.stage === 'orchestrator' && held.phase === 'build' ? 'stopped' : held.phase,
        },
        at,
        worker.label + ' ' + (e.status === 'completed' ? 'reported' : e.status),
      ),
    )

    if (worker.stage === 'orchestrator') {
      return next(e)
    }

    if (worker.stage === 'review') {
      await deliverReviews($)

      return { consumed: 'atelier hands the reviews to the design lead in one message' }
    }

    const resolve = reportWaiters.get(e.agentId)

    if (resolve !== undefined) {
      reportWaiters.delete(e.agentId)
      resolve({ status: e.status, text: e.text })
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
