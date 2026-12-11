import { atom, read, update } from 'claude-code'
import type { Hook, Register } from 'claude-code'

import type { Focus, Layer, Pass, Phase, Run, SendsBack, Side, StageDef, Task, Worker } from '../types'
import { ago, belowOf, columnOf, renderBoard, returnLine, returnOf, stepOf, stepsOf } from './board'
import { GLOBAL_TEMPLATE, JUNK, portable, DEFAULT_CONFIG, agentName, commandsOf, leadTeamsOf, parseConfig, runStagesOf, taskTeamsOf, teamsAt, template, testCommandsOf, writes } from './config'
import type { Angle, Config, Team } from './config'
import { detect, isRead, isSkipped } from './detect'
import { parseDiff } from './diff'
import type { Changes } from './diff'
import type { Toolchain } from './detect'
import { normalize, ownerOf, relativeTo } from './globs'
import type { Zone } from './globs'
import { backMessage, cutEnd, endMessage, inputOf, layerText, leadBrief, leadReminder, orchestratorBrief, orchestratorPrompt, partsOf, sortReport, stageBrief, teamPrompt, testersOf, whereOf, workerBrief } from './prompts'
import type { Committed, Spec } from './prompts'

/** The engine interface, as every hook is handed it. */
type Api = Parameters<Hook<'session.start'>>[0]

const DIR = '.atelier'
const CONFIG_PATH = DIR + '/atelier.yml'
const RUNS = DIR + '/runs'
const BOARD_PATH = RUNS + '/board.html'

const STOPPED = 'The run was stopped. End now with a short final report.'
const OVER = 'The run is over. End now with a short final report.'
// How much of an agent's report the run keeps in its state.
const REPORT_LIMIT = 20_000

/** What a team's agent ended with, or that it did not report in time. */
type Report = { status: 'completed' | 'failed' | 'stopped' | 'timeout'; text: string }

/** An agent the mod asks for, and what came of it. cwd: the folder it works in, absolute; empty for the session's. */
type SpawnAsk = { type: string; description: string; prompt: string; cwd: string }
type Started = { agentId: string; deny?: undefined } | { deny: string; agentId?: undefined }

const enabledAtom = atom({ plugin: 'atelier', key: 'enabled' } as const, false)
const briefedAtom = atom({ plugin: 'atelier', key: 'briefed' } as const, false)
const focusAtom = atom({ plugin: 'atelier', key: 'focus' } as const, null as Focus | null)
const runsAtom = atom({ plugin: 'atelier', key: 'runs' } as const, [] as Run[])
// The one run 0.2.0 and the first 0.3.0 stored: moved into runs as the mod loads.
const oldRunAtom = atom({ plugin: 'atelier', key: 'run' } as const, null as Run | null)
const askedAtom = atom({ plugin: 'atelier', key: 'asked' } as const, 0)
const designAtom = atom({ plugin: 'atelier', key: 'design' } as const, [] as Worker[])
const stackAtom = atom({ plugin: 'atelier', key: 'stack' } as const, [] as Layer[])

// How many runs that ended the session keeps, for the board and the status.
const ENDED_KEPT = 8
// How many runs under way the band shows a row of steps for.
const BAND_ROWS = 3

// One start of a run at a time: two at once would each see room for one
// more run, and could pick the same name for a new layer.
let starting: Promise<unknown> = Promise.resolve()

const oneAtATime = <T,>(work: () => Promise<T>): Promise<T> => {
  const turn = starting.then(work, work)

  starting = turn.catch(() => undefined)

  return turn
}

// What a tool call of an orchestrator waits on, each with the run it is of.
// They live in this copy of the module: a reload of the mod mid-run loses
// them, and the call then answers at its timeout. The engine itself waits on
// nothing of the kind: see advance.
const reportWaiters = new Map<string, { run: string; resolve: (report: Report) => void }>()
// The report each agent at work owes, for a second call that waits on the same agent.
const awaited = new Map<string, Promise<Report>>()
const answerWaiters = new Map<string, { run: string; resolve: (answer: string) => void }>()
const spawnQueue: { run: string; ask: SpawnAsk; settle: (started: Started) => void }[] = []
const registered = new Map<string, () => Promise<void>>()
// Messages for the design lead, each a turn of its own once the session is idle.
const outbox: string[] = []
// Messages that wake an agent of a run for another round.
const wakeQueue: { run: string; agentId: string; text: string; settle: (isDelivered: boolean) => void }[] = []
// The passes whose command this copy of the module started. A command the
// state shows at work that is not here was started by a copy a reload
// replaced, and its result went with that copy: it runs again.
const launched = new Set<string>()
// The runs a step is being made for, and those whose agents are being
// started or woken: one at a time for each run, the runs apart. See advance.
const advancing = new Set<string>()
const draining = new Set<string>()

let config: Config = DEFAULT_CONFIG
let configProblems: string[] = []
let hasConfigFile = false
// The config of the person's own that is laid over what was read off the
// project, when the project has no file: its name and where it is.
let globalInUse: { name: string; path: string } | null = null
// What the last scan of the project found: its config where it has no file.
let detected: Toolchain[] = []
let publishing: Promise<void> = Promise.resolve()
// What each run changed since it started, as last read, by run; and the runs being read.
const changesOf = new Map<string, Changes>()
const diffing = new Set<string>()
// Each run's state.json as last written, so that one that did not change is not written again.
const written = new Map<string, string>()
// What agents were given, by run and file name: the files themselves are the run's.
const told = new Map<string, string>()
let toldCount = 0
let isIgnoreWritten = false
// The workflow editor's server, while one runs: stop ends its loop, and so the server.
let editor: { stop: () => void } | null = null
// The session's folder, absolute, as session.start names it, read again at
// each one (a reload starts this copy's variables over, and fires it again).
// The module's records, the config, the specs and the project's git are all
// taken there: a hook raised for an agent that works in a folder of its own,
// a worktree, resolves a relative path, a process's default folder and
// $.session.cwd() against that agent's folder, so the module uses none of them.
let sessionFolder = ''

/** A path of the session's, absolute: a relative one is under the session's folder, '' and '.' are that folder. */
const inSession = (path: string): string =>
  path.startsWith('/') || sessionFolder === ''
    ? path
    : path === '' || path === '.'
      ? sessionFolder
      : sessionFolder.replace(/\/+$/, '') + '/' + path.replace(/^\.\//, '')

/** Where a process of the module runs: in folder when one is named, else in the session's folder. */
const runIn = (folder = ''): { cwd?: string } => {
  const cwd = folder === '' ? sessionFolder : folder

  return cwd === '' ? {} : { cwd }
}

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
        // A team that reads is woken with no task.
        return [key, clip(items.map(item => text(item?.team) + (texts(item?.task_ids).length === 0 ? '' : ' on ' + texts(item?.task_ids).join(', ')) + ': ' + clip(text(item?.message), 80)).join('; '), 240)]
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
      level.slice(0, 200).map(async dir => ({ dir, listed: await $.fs.list(inSession(dir === '' ? '.' : dir)).catch(() => []) })),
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
        contents[path] = (await $.fs.read(inSession(path)).catch(() => '')).slice(0, 200_000)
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
    const found = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeoutMs: 10_000, ...runIn() })

    if (found.exitCode === 0 && found.stdout.trim().startsWith('/')) {
      return found.stdout.trim()
    }
  } catch {
    // No git here.
  }

  return inSession('')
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
    source = await $.fs.read(inSession(CONFIG_PATH))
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

/** What the workflow editor's server said as it started: where it listens, or why it did not start. */
type EditorStart = { url: string; problem?: undefined } | { problem: string; url?: undefined }

/**
 * Starts the workflow editor's server on its start document and reads it in
 * the background for as long as it runs: leaving the loop kills the child.
 * Resolves with the first thing it says of itself, or with why it said none.
 */
const startEditor = ($: Api, start: string): Promise<EditorStart> =>
  new Promise(settle => {
    let isSettled = false
    const answer = (value: EditorStart): void => {
      if (!isSettled) {
        isSettled = true
        settle(value)
      }
    }
    const child = $.process.spawn({ argv: ['node', $.plugin.root + '/editor/server.mjs'], input: start })
    const mine = {
      stop: () => {
        void child.return({ code: null, signal: 'SIGTERM' }).catch(() => undefined)
      },
    }

    editor = mine
    void (async () => {
      let pending = ''

      try {
        for await (const piece of child) {
          if (piece.stream !== 'stdout' || isSettled) {
            continue
          }

          const lines = (pending + piece.text).split('\n')

          pending = lines.pop() ?? ''

          for (const line of lines) {
            if (line.startsWith('ATELIER_EDITOR_ERROR')) {
              answer({ problem: line.slice('ATELIER_EDITOR_ERROR'.length).trim() })
            } else if (line.startsWith('ATELIER_EDITOR ')) {
              answer({ url: line.slice('ATELIER_EDITOR '.length).trim() })
            }
          }
        }

        answer({ problem: 'it ended before it said where it listens' })
      } catch (error) {
        answer({ problem: 'node could not be started (' + (error instanceof Error ? error.message : String(error)).split('\n')[0] + ')' })
      } finally {
        if (editor === mine) {
          editor = null
        }
      }
    })()
  })

/** Ends the editor's server, if one runs. */
const stopEditor = (): void => {
  editor?.stop()
  editor = null
}

/**
 * Waits about ten seconds at most for the editor's first line, beside
 * children that sleep, as held does; where there is no sleep to run, the
 * plain wait, shorter, out of the hook's own time.
 */
const editorStarted = async ($: Api, starting: Promise<EditorStart>): Promise<EditorStart> => {
  const got: { value: EditorStart | null } = { value: null }

  void starting.then(value => {
    got.value = value
  })

  for (let second = 0; second < 10 && got.value === null; second += 1) {
    await Promise.race([starting, $.process.run(['sleep', '1'], { timeoutMs: 5_000 }).catch(() => $.clock.sleep(800))])
  }

  return got.value ?? { problem: 'it did not say where it listens within ten seconds' }
}

const settingsOf = (team: { model: string; effort: string; permissionMode: string }) => ({
  ...(team.model === '' ? {} : { model: team.model }),
  effort: team.effort,
  ...(team.permissionMode === '' ? {} : { permissionMode: team.permissionMode }),
})

// No agent of a team messages or spawns: a stage's one link is its orchestrator.
const NO_LINKS = ['SendMessage', 'Agent']
// A team that reads changes no file.
const NO_WRITES = ['Edit', 'Write', 'NotebookEdit', ...NO_LINKS]

/** The agent type of a stage's orchestrator: atelier:<this>. */
const orchestratorName = (stage: StageDef): string => 'orchestrator-' + stage.name

/**
 * Registers the orchestrator of each stage that has one, with the stage's
 * own model, effort, prompt and skills, and one agent type per team that is on, from
 * the config in force. A name registered again is replaced; the type of a
 * team or a stage the YAML no longer has is taken out.
 */
const registerAgents = async ($: Api): Promise<void> => {
  const kept = new Set<string>()

  for (const stage of config.stages.filter(item => item.mode === 'orchestrated' && teamsAt(config, item.name).length > 0)) {
    const name = orchestratorName(stage)
    const made = await $.agent.register({
      name,
      description: 'Splits the ' + stage.name + ' stage of an atelier run among its teams. Started by the atelier only.',
      prompt: orchestratorPrompt(config, stage),
      tools: [
        'Read',
        'Grep',
        'Glob',
        'mcp__atelier__dispatch',
        'mcp__atelier__feedback',
        // A task has a verdict where the stage has teams that write it.
        ...(teamsAt(config, stage.name).some(writes) ? ['mcp__atelier__mark'] : []),
        'mcp__atelier__escalate',
      ],
      background: true,
      ...settingsOf(stage.orchestrator ?? config.orchestrator),
      ...((stage.orchestrator ?? config.orchestrator).skills.length === 0 ? {} : { skills: (stage.orchestrator ?? config.orchestrator).skills }),
    })

    kept.add(name)
    registered.set(name, made.dispose)
  }

  for (const team of config.teams.filter(item => item.max > 0)) {
    const stage = config.stages.find(item => item.name === team.stage)

    // A team whose stage is not in the pipeline is not in force, and no team works at a command.
    if (stage === undefined || stage.mode === 'command') {
      continue
    }

    const isLeads = stage.mode === 'lead'
    const made = await $.agent.register({
      name: agentName(team),
      description:
        team.description +
        (isLeads
          ? ' Give it the spec\'s path' + (team.angles.length === 0 ? '' : ' and one angle') + '. ' + (writes(team) ? 'For' : 'Reads only; for') + ' the atelier design lead.'
          : ' Started by the atelier only, at the ' + stage.name + ' stage of a run.'),
      prompt: teamPrompt(team, config),
      ...(team.tools.length === 0 ? {} : { tools: team.tools }),
      disallowedTools: [...(writes(team) ? NO_LINKS : NO_WRITES), ...team.disallowedTools],
      ...(team.skills.length === 0 ? {} : { skills: team.skills }),
      ...(team.claudeMd ? {} : { omitClaudeMd: true as const }),
      // The lead waits for an agent of its own stage; a run's agents work behind it.
      ...(isLeads ? {} : { background: true as const }),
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

/** Wakes an agent of a run with a message, from the session's timer as a spawn is: see drain. */
const wake = (runId: string, agentId: string, message: string): Promise<boolean> =>
  new Promise(settle => {
    wakeQueue.push({ run: runId, agentId, text: message, settle })
  })

/** Asks for an agent of a run. The session's timer makes the spawn: see drain. */
const startAgent = (runId: string, ask: SpawnAsk): Promise<Started> =>
  new Promise(settle => {
    spawnQueue.push({ run: runId, ask, settle })
  })

/** Takes out the first job of a run from a queue. */
const takeFor = <T extends { run: string },>(queue: T[], runId: string): T | undefined => {
  const at = queue.findIndex(job => job.run === runId)

  return at === -1 ? undefined : queue.splice(at, 1)[0]
}

/** Starts an agent now: called from the session's timer alone, where a spawn is the main conversation's own. */
const spawnNow = async ($: Api, ask: SpawnAsk): Promise<Started> => {
  try {
    // An agent of a run in a worktree works in it; the engine may refuse the folder, as it may any spawn.
    const started = await $.agent.spawn({ subagentType: ask.type, description: ask.description, prompt: ask.prompt, ...(ask.cwd === '' ? {} : { cwd: ask.cwd }) })

    if (started.deny !== undefined) {
      return { deny: started.deny }
    }

    // An answer without the id: the list names the agent by its description, which is its own.
    const agentId = started.agentId ?? (await $.agent.list().catch(() => [])).findLast(agent => agent.description === ask.description)?.id

    return agentId === undefined ? { deny: 'the agent started, but the engine gave no id for it' } : { agentId }
  } catch (error) {
    return { deny: error instanceof Error ? error.message : String(error) }
  }
}

/** Wakes an agent with a message now; whether it was delivered. */
const wakeNow = async ($: Api, agentId: string, message: string): Promise<boolean> => {
  try {
    return (await $.session.send({ to: { agentId }, text: message })).isDelivered
  } catch {
    return false
  }
}

/**
 * Starts and wakes the agents asked for and sends the lead its messages. It runs from
 * a timer set at the session's start and not from the tool call that asked:
 * a spawn made while handling a subagent's call counts one level deeper, and
 * the engine refuses one past its depth cap, while a timer's spawn is the
 * main conversation's own. A message sent from the timer waits on the
 * session alone, not on the call that wrote it. Each run's agents are
 * started and woken in turn, the runs apart: a spawn that hangs holds its
 * own run alone.
 */
const drain = async ($: Api): Promise<void> => {
  for (let message = outbox.shift(); message !== undefined; message = outbox.shift()) {
    void Promise.resolve($.prompt.submit({ text: message })).catch(() => undefined)
  }

  for (const runId of new Set([...wakeQueue, ...spawnQueue].map(job => job.run))) {
    if (draining.has(runId)) {
      continue
    }

    draining.add(runId)
    void (async () => {
      try {
        for (let job = takeFor(wakeQueue, runId); job !== undefined; job = takeFor(wakeQueue, runId)) {
          job.settle(await wakeNow($, job.agentId, job.text))
        }

        for (let job = takeFor(spawnQueue, runId); job !== undefined; job = takeFor(spawnQueue, runId)) {
          job.settle(await spawnNow($, job.ask))
        }
      } finally {
        draining.delete(runId)
      }
    })()
  }
}

/**
 * Writes the board and each run's state. One write at a time, in order: the
 * page is written beside its name and moved over it, so a browser that
 * reloads meanwhile reads a whole page.
 */
const publish = ($: Api): Promise<void> => {
  publishing = publishing
    .then(async () => {
      // What the mod writes under .atelier/ is no part of the project's history.
      if (!isIgnoreWritten) {
        await ignore($).catch(() => undefined)
        isIgnoreWritten = true
      }

      const runs = await read($, runsAtom)
      const messages: Record<string, string> = {}

      for (const run of runs) {
        for (const entry of run.log.slice(-80)) {
          if (entry.detail !== undefined) {
            const key = run.id + '/' + entry.detail
            // After a reload of the mod the files still hold what was said.
            const body = told.get(key) ?? (await $.fs.read(inSession(RUNS + '/' + run.id + '/messages/' + entry.detail)).catch(() => ''))

            told.set(key, body)
            messages[key] = body
          }
        }
      }

      // What a run the session no longer keeps changed is forgotten.
      for (const id of [...changesOf.keys()]) {
        if (!runs.some(run => run.id === id)) {
          changesOf.delete(id)
        }
      }

      const html = renderBoard({
        runs,
        changes: Object.fromEntries(changesOf),
        messages,
        design: await read($, designAtom),
        focus: await read($, focusAtom),
        isEnabled: await read($, enabledAtom),
        now: await $.clock.now(),
        refreshSeconds: config.boardRefreshSeconds,
        stages: config.stages,
        stack: await read($, stackAtom),
      })

      await $.fs.write(inSession(BOARD_PATH + '.tmp'), html)
      await $.fs.rename(inSession(BOARD_PATH + '.tmp'), inSession(BOARD_PATH))

      for (const run of runs) {
        const state = JSON.stringify(run, null, 2) + '\n'

        if (written.get(run.id) !== state) {
          await $.fs.write(inSession(RUNS + '/' + run.id + '/state.json'), state)
          written.set(run.id, state)
        }
      }
    })
    .catch(() => undefined)

  return publishing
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
  await $.fs.write(inSession(RUNS + '/' + runId + '/messages/' + name), body).catch(() => undefined)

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

/**
 * The run's working tree as a git tree, compared with base when there is
 * one; null outside a repository. The tree is the run's folder, its worktree
 * where it has one; the index and the diff are the run's records, in the
 * session's folder.
 */
const snapshot = async ($: Api, run: Run, base: string): Promise<string | null> => {
  try {
    const folder = inSession(RUNS + '/' + run.id)
    const done = await $.process.run(['sh', '-c', SNAPSHOT, 'sh', folder + '/git-index', base, folder + '/changes.diff'], { timeoutMs: 60_000, ...runIn(run.cwd) })
    const tree = done.stdout.trim()

    return done.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(tree) ? tree : null
  } catch {
    return null
  }
}

/**
 * Reads again what a run changed in its folder since it started, and writes
 * the board with it. One reading at a time for each run.
 */
const refreshChanges = async ($: Api, runId: string, isWatching = false): Promise<void> => {
  const run = (await read($, runsAtom)).find(item => item.id === runId)
  const base = run?.base ?? null

  if (run === undefined || base === null || diffing.has(runId) || (isWatching && run.phase !== 'running')) {
    return
  }

  diffing.add(runId)

  try {
    if ((await snapshot($, run, base)) === null) {
      return
    }

    const source = await $.fs.read(inSession(RUNS + '/' + run.id + '/changes.diff')).catch(() => '')
    const zones = zonesOf(run)

    changesOf.set(run.id, {
      at: await $.clock.now(),
      isCut: source.length >= 780_000,
      files: parseDiff(source)
        .slice(0, 300)
        .map(file => ({
          ...file,
          owner: ownerOf(file.path, zones),
          taskIds: run.tasks.filter(task => Object.values(task.paths).some(paths => paths.includes(file.path))).map(task => task.id),
        })),
    })
  } finally {
    diffing.delete(runId)
  }

  await publish($)
}

/**
 * Reads again what each run under way changed, each in its own folder, side
 * by side; with isAll, the ended runs not read yet too.
 */
const refreshRuns = async ($: Api, isAll = false): Promise<void> => {
  const runs = await read($, runsAtom)

  await Promise.all(
    runs
      .filter(run => run.phase === 'running' || (isAll && !changesOf.has(run.id)))
      .map(run => refreshChanges($, run.id, !isAll).catch(() => undefined)),
  )
}

/** What a command came to: its exit code (null when it could not start or did not finish) and what it printed. */
type Ran = { exitCode: number | null; stdout: string; output: string }

/** Runs a command, in folder cwd when one is named, else in the session's, and never rejects. */
const ran = async ($: Api, argv: readonly string[], init: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<Ran> => {
  const { cwd = '', ...rest } = init

  try {
    const done = await $.process.run(argv, { timeoutMs: 30_000, ...rest, ...runIn(cwd) })

    return { exitCode: done.exitCode, stdout: done.stdout, output: [done.stdout, done.stderr].filter(part => part.trim() !== '').join('\n').trim() }
  } catch (error) {
    return { exitCode: null, stdout: '', output: error instanceof Error ? error.message : String(error) }
  }
}

/** A git command, in folder when one is named, else in the session's. */
const git = ($: Api, args: readonly string[], folder = '', timeoutMs = 30_000): Promise<Ran> =>
  ran($, ['git', ...args], { timeoutMs, cwd: folder })

/** How a command failed, then what it printed: " (exit 1). What it printed: ...". */
const failed = (done: Ran): string =>
  ' (' + (done.exitCode === null ? 'it did not finish, or could not start' : 'exit ' + done.exitCode) + ').' +
  (done.output === '' ? ' It printed nothing.' : ' What it printed:\n' + tail(done.output, 4_000))

/** What every worktree hook is given, as ATELIER_* variables. */
type HookPlace = { layer: string; branch: string; base: string; worktree: string; run: string; root: string }

/** Runs one of the person's worktree hooks through sh -c, in folder, with the ATELIER_* variables. */
const hook = ($: Api, command: string, folder: string, place: HookPlace): Promise<Ran> =>
  ran($, ['sh', '-c', command], {
    cwd: folder,
    env: {
      ATELIER_LAYER: place.layer,
      ATELIER_BRANCH: place.branch,
      ATELIER_BASE: place.base,
      ATELIER_WORKTREE: place.worktree,
      ATELIER_RUN: place.run,
      ATELIER_ROOT: place.root,
    },
    timeoutMs: config.worktree.timeoutSeconds * 1000,
  })

/** The session's folder, absolute, without a slash at its end: the project's root. */
const rootOf = (): string => inSession('')

/** The commit a ref names, in folder; null when it names none. */
const commitOf = async ($: Api, ref: string, folder = ''): Promise<string | null> => {
  const found = await git($, ['rev-parse', '--verify', '--quiet', ref + '^{commit}'], folder)
  const sha = found.stdout.trim()

  return found.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null
}

/** The worktrees git knows: each one's folder and branch, and whether its folder is gone. None when git cannot tell. */
const worktreesOf = async ($: Api): Promise<{ path: string; branch: string; isGone: boolean }[]> => {
  const listed = await git($, ['worktree', 'list', '--porcelain'])

  if (listed.exitCode !== 0) {
    return []
  }

  return listed.stdout
    .split(/\n\s*\n/)
    .map(block => {
      const lines = block.split('\n')

      return {
        path: lines.find(line => line.startsWith('worktree '))?.slice('worktree '.length).trim() ?? '',
        branch: lines.find(line => line.startsWith('branch '))?.slice('branch '.length).trim().replace(/^refs\/heads\//, '') ?? '',
        isGone: lines.some(line => line.startsWith('prunable')),
      }
    })
    .filter(tree => tree.path !== '')
}

/** How many entries git status lists in a folder, what is under .atelier/ left out where asked; null when git cannot tell. */
const uncommitted = async ($: Api, folder: string, isAtelierLeftOut = false): Promise<number | null> => {
  const status = await git($, ['status', '--porcelain'], folder)

  if (status.exitCode !== 0) {
    return null
  }

  return status.stdout
    .split('\n')
    .filter(line => line.trim() !== '')
    .filter(line => !isAtelierLeftOut || !line.slice(3).replace(/^"/, '').startsWith(DIR + '/'))
    .length
}

/** What .atelier/.gitignore holds by default: all of .atelier/ is out of git but this file and the yml config. */
const IGNORE_DEFAULT = '*\n!.gitignore\n!*.yml\n'

/**
 * Keeps .atelier/ out of git but its config, through .atelier/.gitignore in the
 * session's folder. Where there is no file the default is written. A file with
 * a `*` line is up to date or the person's, and is left alone. Any other file
 * keeps its text and gets the default lines after it, whole: one of them
 * standing before the `*` would be overridden by it. A write that fails
 * rejects: the caller says whether that matters.
 */
const ignore = async ($: Api): Promise<void> => {
  const path = inSession(DIR + '/.gitignore')
  const now = await $.fs.read(path).catch(() => null)

  if (now === null) {
    await $.fs.write(path, IGNORE_DEFAULT, { ifVersion: 0 })

    return
  }

  if (now.split('\n').some(line => line.trim() === '*')) {
    return
  }

  await $.fs.write(path, now + (now === '' || now.endsWith('\n') ? '' : '\n') + IGNORE_DEFAULT)
}

// The lines around atelier's block in the repository's info/exclude: what is
// between them is atelier's, rewritten whole; every other line is the person's.
const EXCLUDE_BEGIN = '# >>> atelier: kept out of the layers\' commits; rewritten by atelier >>>'
const EXCLUDE_END = '# <<< atelier <<<'

/**
 * Has git itself ignore JUNK and worktree.ignore in every worktree of the
 * repository, through a block of its info/exclude (shared by the worktrees,
 * and no file of the project): the commit at a run's end, the board's
 * Changes and the check before a drop then all leave them out alike. The
 * block is written where there is none and rewritten when the list changed;
 * a file git cannot read leaves it as it is. Nothing with worktrees off.
 */
const excludeJunk = async ($: Api, folder = ''): Promise<void> => {
  if (!config.worktree.enabled) {
    return
  }

  const found = await git($, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], folder)
  const path = found.stdout.trim()

  if (found.exitCode !== 0 || !path.startsWith('/')) {
    return
  }

  // Missing is empty; any other failure to read would lose the person's lines.
  const now = await $.fs.read(path).catch((error: unknown) => (String(error).includes('ENOENT') ? '' : null))

  if (now === null) {
    return
  }

  const block = [EXCLUDE_BEGIN, ...new Set([...JUNK, ...config.worktree.ignore]), EXCLUDE_END]
  const lines = now.split('\n')
  const end = lines.findIndex(line => line.trimEnd() === EXCLUDE_END)
  const begin = end < 0 ? -1 : lines.slice(0, end).map(line => line.trimEnd()).lastIndexOf(EXCLUDE_BEGIN)
  const next =
    begin < 0
      ? now + (now === '' || now.endsWith('\n') ? '' : '\n') + block.join('\n') + '\n'
      : [...lines.slice(0, begin), ...block, ...lines.slice(end + 1)].join('\n')

  if (next !== now) {
    await $.fs.write(path, next).catch(() => undefined)
  }
}

/**
 * Where a run starting now works: a layer of the stack, new or worked in
 * again, or none (the session's folder), and what the lead should know of
 * it. folder is the run's folder: the layer's worktree, or the same subfolder
 * of it as the session's folder is of the repository.
 */
type Placed = { layer: Layer | null; isNew: boolean; folder: string; notes: string[] }

/** The worktree git lists for a layer: by its folder, or by its branch where git spells the folder its own way (links resolved). */
const treeOf = async ($: Api, layer: Layer): Promise<{ path: string; branch: string; isGone: boolean } | undefined> => {
  const trees = await worktreesOf($)

  return trees.find(item => item.path === layer.path) ?? trees.find(item => item.branch === layer.branch)
}

/**
 * Finds or makes the place of a run about to start. Inside a git repository
 * with worktrees on, it works in a layer of the stack: the one layer names,
 * which it works in again, or a new one stacked on the one on names, on the
 * layer made last, or on the session's HEAD (on: base, or an empty stack).
 * A new layer's worktree is made here, then set up; a failure makes no
 * layer and refuses the start, and a worktree a failing setup leaves is the
 * person's to look at. Elsewhere the run works in the session's folder, as
 * it always did. A string: why the start is refused.
 */
/** Whether a run starting now works in a layer of the stack: worktrees on, inside a git repository. */
const isStackable = async ($: Api): Promise<boolean> =>
  config.worktree.enabled && (await git($, ['rev-parse', '--is-inside-work-tree'])).stdout.trim() === 'true'

const placeRun = async ($: Api, asked: { on: string; layer: string }, runId: string, specPath: string, at: number, isStacked: boolean): Promise<Placed | string> => {
  if (!isStacked) {
    return asked.on === '' && asked.layer === ''
      ? { layer: null, isNew: false, folder: '', notes: [] }
      : (config.worktree.enabled ? 'This folder is not in a git repository' : 'worktree.enabled is false in the config in force') +
          ': a run works in the session\'s folder, and there is no stack. Start it without on and layer.'
  }

  const root = rootOf()
  const stack = await read($, stackAtom)
  const names = stack.length === 0 ? 'it has none yet' : 'its layers: ' + stack.map(item => item.name).join(', ')
  // A session in a subfolder of the repository: its runs work in that subfolder of their worktree.
  const prefix = (await git($, ['rev-parse', '--show-prefix'])).stdout.trim().replace(/\/+$/, '')
  const folderOf = (path: string): string => (prefix === '' ? path : path + '/' + prefix)

  if (asked.layer !== '') {
    const layer = stack.find(item => item.name === asked.layer)

    if (layer === undefined) {
      return 'There is no layer "' + asked.layer + '" in this session\'s stack (' + names + ').'
    }

    const tree = await treeOf($, layer)

    if (tree === undefined || tree.isGone) {
      return 'The worktree of layer ' + layer.name + ' at ' + layer.path + ' is gone. /atelier drop ' + layer.name + ' takes the layer out of the stack.'
    }

    await excludeJunk($, layer.path)

    const left = await uncommitted($, layer.path)

    return {
      layer: { ...layer, runs: [...layer.runs, runId] },
      isNew: false,
      folder: folderOf(layer.path),
      notes: left === null || left === 0 ? [] : ['Its worktree has ' + plural(left, 'uncommitted change') + ': the run works over what is there, and the commit at its end takes it in too.'],
    }
  }

  const below = asked.on === 'base' ? undefined : asked.on === '' ? stack.at(-1) : stack.find(item => item.name === asked.on)

  if (asked.on !== '' && asked.on !== 'base' && below === undefined) {
    return 'There is no layer "' + asked.on + '" to stack on (' + names + '); on: base stacks the run on the session\'s own branch.'
  }

  // At the bottom, the session's branch, or its commit where it is on none.
  const head = below === undefined ? await git($, ['symbolic-ref', '--quiet', '--short', 'HEAD']) : null
  const asRef = below?.branch ?? (head !== null && head.exitCode === 0 && head.stdout.trim() !== '' ? head.stdout.trim() : 'HEAD')
  const baseCommit = await commitOf($, asRef)

  if (baseCommit === null) {
    return below === undefined
      ? 'The session\'s HEAD has no commit yet, and a worktree starts from one. Have the person make a first commit, or set worktree.enabled: false in ' + CONFIG_PATH + '.'
      : 'The branch ' + below.branch + ' of layer ' + below.name + ' has no commit git can read. /atelier status shows the stack.'
  }

  const base = asRef === 'HEAD' ? baseCommit : asRef
  const slug = (specPath.split('/').at(-1) ?? '').replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 40) || 'layer'
  const dir = normalize(config.worktree.dir.startsWith('/') ? config.worktree.dir : root + '/' + config.worktree.dir)
  // The spec's slug, made unique: in the stack, among the branches, and among the folders.
  const isFree = async (name: string): Promise<boolean> =>
    !stack.some(item => item.name === name) &&
    (await commitOf($, 'refs/heads/' + config.worktree.branch.replaceAll('{name}', name))) === null &&
    !(await $.fs.stat(dir + '/' + name).then(() => true, () => false))
  let name = slug

  for (let count = 2; !(await isFree(name)); count += 1) {
    if (count > 50) {
      return 'No name is free for a new layer from ' + specPath + ': ' + slug + ' to ' + slug + '-50 are all taken, in the stack, as branches or as folders of ' + dir + '.'
    }

    name = slug + '-' + count
  }

  const branch = config.worktree.branch.replaceAll('{name}', name)
  let path = dir + '/' + name
  const place: HookPlace = { layer: name, branch, base, worktree: path, run: runId, root }

  // Before the worktree is there: the exclude is the repository's, and the setup may make junk too.
  await excludeJunk($)

  if (config.worktree.create === '') {
    // Worktrees atelier makes under .atelier/ are no part of the project's history.
    const kept = relativeTo(root + '/' + DIR, dir)

    if (kept !== null && kept !== '') {
      await ignore($).catch(() => undefined)
    }

    const made = await git($, ['worktree', 'add', '-b', branch, path, base], '', config.worktree.timeoutSeconds * 1000)

    if (made.exitCode !== 0) {
      return 'git worktree add -b ' + branch + ' ' + path + ' ' + base + ' failed' + failed(made)
    }

    // The folder as git spells it, which the later commands compare with.
    path = (await worktreesOf($)).find(item => item.branch === branch && !item.isGone)?.path ?? path
  } else {
    const made = await hook($, config.worktree.create, root, place)

    if (made.exitCode !== 0) {
      return 'worktree.create failed, and no worktree was made for the run' + failed(made)
    }

    // What the command printed is the person's: the worktree is found by its branch.
    const tree = (await worktreesOf($)).find(item => item.branch === branch && !item.isGone)

    if (tree === undefined) {
      return 'worktree.create exited 0, but git lists no worktree on the branch ' + branch + ', so the run did not start.' + (made.output === '' ? ' It printed nothing.' : ' What it printed:\n' + tail(made.output, 4_000))
    }

    path = tree.path
  }

  if (config.worktree.setup !== '') {
    const set = await hook($, config.worktree.setup, path, { ...place, worktree: path })

    if (set.exitCode !== 0) {
      return (
        'worktree.setup failed in ' + path + ', so the run did not start and no layer was added to the stack. The worktree is left there, on the branch ' + branch +
        ', for the person to look at; git worktree remove --force ' + path + ' and git branch -D ' + branch + ' take it away' + failed(set)
      )
    }
  }

  // What the new worktree does not have: it starts from committed state alone.
  const notes: string[] = []

  if (below === undefined) {
    const left = await uncommitted($, '', true)

    if (left !== null && left > 0) {
      notes.push('This folder has ' + plural(left, 'uncommitted change') + ' (outside ' + DIR + '/) that the new worktree does not have: it starts from the last commit of ' + base + '.')
    }
  } else {
    const busy = underWay(await read($, runsAtom)).find(item => item.layer === below.name)
    const left = await uncommitted($, below.path)

    if (busy !== undefined) {
      notes.push('Layer ' + below.name + ' has run ' + busy.id + ' under way: the new layer starts from its last commit, without what that run is making.')
    }

    if (left !== null && left > 0) {
      notes.push('Layer ' + below.name + ' has ' + plural(left, 'uncommitted change') + ' in its worktree that the new layer does not have: it starts from the last commit of ' + below.branch + '.')
    }
  }

  return {
    layer: { name, branch, path, on: below?.name ?? '', base, baseCommit, specPath, runs: [runId], commit: '', createdAt: at },
    isNew: true,
    folder: folderOf(path),
    notes,
  }
}

/**
 * Commits what a run that is done leaves in its layer's worktree, all of it
 * but the run records a .atelier/runs/ there would hold (the session's are in
 * its own folder, and none belongs in the layer), under the spec's title,
 * with a line that names the run.
 */
const commitRun = async ($: Api, run: Run, layer: Layer): Promise<Committed> => {
  // Brought up to date first: the config may have changed since the layer was made.
  await excludeJunk($, run.cwd)

  const added = await git($, ['add', '-A', '--', ':/', ':(exclude)' + RUNS], run.cwd, 120_000)

  if (added.exitCode !== 0) {
    return { failed: 'git add -A' + failed(added) }
  }

  const staged = await git($, ['diff', '--cached', '--quiet'], run.cwd)

  if (staged.exitCode === 0) {
    return { none: true }
  }

  if (staged.exitCode !== 1) {
    return { failed: 'git diff --cached --quiet' + failed(staged) }
  }

  const spec = await $.fs.read(inSession(run.specPath)).catch(() => '')
  const title = /^ {0,3}#{1,6}[ \t]+(.+?)[ \t#]*$/m.exec(spec)?.[1]?.trim() || layer.name
  const made = await git($, ['commit', '-m', title, '-m', 'Made by atelier run ' + run.id + '.'], run.cwd, 120_000)

  if (made.exitCode !== 0) {
    return { failed: 'git commit' + failed(made) }
  }

  const sha = await commitOf($, 'HEAD', run.cwd)

  return sha === null ? { failed: 'git commit exited 0, but the commit it made cannot be read in ' + run.cwd + '.' } : { made: sha, title }
}

/**
 * The end of a run that has a layer: a run that is done has its work
 * committed there, and the layer records the commit; a stopped one commits
 * nothing. Says so, for the run's last message.
 */
const closeLayer = async ($: Api, run: Run): Promise<string> => {
  const layer = (await read($, stackAtom)).find(item => item.name === run.layer)

  if (layer === undefined) {
    return ''
  }

  const committed = run.phase === 'done' ? await commitRun($, run, layer) : null

  if (committed !== null && 'made' in committed) {
    await update($, stackAtom, list => list.map(item => (item.name === layer.name ? { ...item, commit: committed.made } : item)))
  }

  await mutate($, run.id, (held, at) =>
    logged(
      held,
      at,
      committed === null
        ? 'nothing committed: the run stopped, and its work is left in ' + layer.path
        : 'made' in committed
          ? 'committed ' + committed.made.slice(0, 7) + ' on ' + layer.branch
          : 'none' in committed
            ? 'nothing to commit on ' + layer.branch
            : 'the commit on ' + layer.branch + ' failed: the work is left in ' + layer.path,
    ),
  )

  return layerText(layer, committed)
}

/**
 * The stack as the status lists it, the bottom first: each layer's branch,
 * what it is stacked on, its last commit, its folder, a run under way in it,
 * and how many commits its base has that it has not (it needs a rebase).
 * A git that fails leaves that last part out.
 */
const stackLines = async ($: Api, runs: readonly Run[]): Promise<string[]> => {
  const stack = await read($, stackAtom)

  if (stack.length === 0) {
    return []
  }

  const lines = await Promise.all(
    stack.map(async layer => {
      const behind = await git($, ['rev-list', '--count', layer.branch + '..' + layer.base])
      const count = behind.exitCode === 0 ? Number.parseInt(behind.stdout.trim(), 10) : 0
      // A rebase or an amend moves the branch: the commit named is the one it has now.
      const head = layer.commit === '' ? null : await commitOf($, 'refs/heads/' + layer.branch)
      const commit = head ?? layer.commit

      if (commit !== layer.commit) {
        await update($, stackAtom, list => list.map(item => (item.name === layer.name ? { ...item, commit } : item)))
      }

      return (
        '  ' + layer.name + ': branch ' + layer.branch + ', on ' + belowOf(layer) + ', ' + (commit === '' ? 'no commit yet' : 'last commit ' + commit.slice(0, 7)) + ', in ' + layer.path +
        underWay(runs)
          .filter(run => run.layer === layer.name)
          .map(run => '; run ' + run.id + ' is under way in it')
          .join('') +
        (count > 0 ? '; ' + layer.base + ' has ' + plural(count, 'commit') + ' it has not: it needs a rebase' : '')
      )
    }),
  )

  return ['Stack, the bottom first:', ...lines]
}

/** Changes one run, if the session still has it, and writes the board again. */
const mutate = async ($: Api, runId: string, change: (run: Run, at: number) => Run): Promise<void> => {
  const at = await $.clock.now()

  await update($, runsAtom, runs => runs.map(run => (run.id === runId ? change(run, at) : run)))
  void publish($)
}

/** The runs under way. */
const underWay = (runs: readonly Run[]): Run[] => runs.filter(run => run.phase === 'running')

/** The run an agent works for: an agent's id is one run's alone. */
const runWith = (runs: readonly Run[], agentId: string | undefined): Run | undefined =>
  agentId === undefined ? undefined : runs.find(run => run.workers.some(worker => worker.id === agentId))

/** The runs the session keeps: each one under way, and the last ENDED_KEPT to end, in the order they started. */
const keptOf = (runs: readonly Run[]): Run[] => {
  // A run's log ends with its end.
  const endOf = (run: Run): number => run.log.at(-1)?.at ?? run.startedAt
  const ended = runs.filter(run => run.phase !== 'running').sort((one, other) => endOf(one) - endOf(other))
  const dropped = new Set(ended.slice(0, Math.max(0, ended.length - ENDED_KEPT)).map(run => run.id))

  return runs.filter(run => !dropped.has(run.id))
}

const withTasks = (run: Run, ids: readonly string[], change: (task: Task) => Task): Run => ({
  ...run,
  tasks: run.tasks.map(task => (ids.includes(task.id) ? change(task) : task)),
})

const withSide = (run: Run, team: string, ids: readonly string[], side: Side): Run =>
  withTasks(run, ids, task => ({ ...task, sides: { ...task.sides, [team]: side } }))


/** The agent a run records, as it starts: id is empty for one that did not. */
const workerOf = (fields: { id: string; team: string; stage: string; label: string; pass: number; taskIds?: readonly string[]; why?: string }, at: number): Worker => ({
  id: fields.id,
  team: fields.team,
  stage: fields.stage,
  label: fields.label,
  taskIds: [...(fields.taskIds ?? [])],
  status: fields.id === '' ? 'failed' : 'running',
  startedAt: at,
  endedAt: fields.id === '' ? at : null,
  runs: 1,
  pass: fields.pass,
  report: fields.id === '' ? 'did not start: ' + (fields.why ?? '') : '',
})

const withPass = (run: Run, id: number, change: (pass: Pass) => Pass): Run => ({
  ...run,
  passes: run.passes.map(pass => (pass.id === id ? change(pass) : pass)),
})

/** A pass the engine has moved on from, with what came of it. */
const over = (run: Run, id: number, at: number, outcome: string): Run =>
  withPass(run, id, pass => ({ ...pass, state: 'over', endedAt: pass.endedAt ?? at, outcome }))

const passKey = (run: Run, pass: Pass): string => run.id + '/' + pass.id

/** The stages the run goes through, in order: those after design with a team on, and the commands. */
const orderOf = (run: Run): StageDef[] => runStagesOf(config, run.stages)

/** The stage the run goes on to after the one named; undefined after the last. */
const nextAfter = (run: Run, name: string): StageDef | undefined => {
  const order = orderOf(run)
  const at = order.findIndex(stage => stage.name === name)

  return at === -1 ? undefined : order[at + 1]
}

/**
 * The run entering a stage: a pass of its own, which the next step starts.
 * from and sent: the stage whose return brought the run here, and what it sent.
 */
const entered = (run: Run, stage: string, at: number, from = '', sent = ''): Run =>
  logged(
    {
      ...run,
      stage,
      passes: [
        ...run.passes,
        { id: run.passes.length + 1, stage, state: 'starting', verdict: null, startedAt: at, endedAt: null, from, sent, report: '', fix: '', decide: '', answer: '', outcome: '' },
      ],
    },
    at,
    from === '' ? stage + ' started' : stage + ' started again: ' + from + ' sent the run back',
  )

/** ", round 2" for the second time a stage works in the run: the labels of its agents stay apart. */
const roundOf = (run: Run, pass: Pass): string => {
  const round = run.passes.filter(item => item.stage === pass.stage && item.id <= pass.id).length

  return round <= 1 ? '' : ', round ' + round
}

/**
 * Adds a question of a run for the design lead and resolves its id: the
 * session's next one, unique across its runs even when two are asked at once.
 */
const addQuestion = async ($: Api, runId: string, fields: { text: string; about: 'escalate' | 'then' | 'decisions'; pass: number }, change: (run: Run) => Run = run => run): Promise<string> => {
  const at = await $.clock.now()
  const made = { id: '' }

  await update($, askedAtom, count => {
    made.id = 'q' + (count + 1)

    return count + 1
  })
  await update($, runsAtom, runs =>
    runs.map(run =>
      run.id === runId ? change({ ...run, questions: [...run.questions, { id: made.id, text: fields.text, askedAt: at, answer: null, about: fields.about, pass: fields.pass }] }) : run,
    ),
  )
  void publish($)

  return made.id
}

/**
 * Moves each run under way on: each step reads its run from the session's
 * state and makes one move, until there is none to make. It runs from the
 * session's timer, where what it starts is the main conversation's own (see
 * drain), and it waits on nothing that lives in this module alone: a reload
 * of the mod finds each run where the state left it, and the next tick goes
 * on from there. One step at a time for each run; the runs go side by side,
 * so one that waits on a spawn holds no other.
 */
const advance = async ($: Api): Promise<void> => {
  for (const run of underWay(await read($, runsAtom))) {
    if (!advancing.has(run.id)) {
      void advanceRun($, run.id)
    }
  }
}

/** Makes the moves of one run, one after the other, until there is none to make. */
const advanceRun = async ($: Api, runId: string): Promise<void> => {
  advancing.add(runId)

  try {
    for (let count = 0; count < 50 && (await step($, runId)); count += 1) {
      // Each step reads the run again.
    }
  } catch {
    // A step that failed is made again at the next tick.
  } finally {
    advancing.delete(runId)
  }
}

/** One move of a run, if there is one to make; whether it made one. */
const step = async ($: Api, runId: string): Promise<boolean> => {
  const run = (await read($, runsAtom)).find(item => item.id === runId)
  const pass = run?.passes.at(-1)

  if (run === undefined || run.phase !== 'running' || pass === undefined) {
    return false
  }

  const stage = run.stages.find(item => item.name === pass.stage)

  if (stage === undefined) {
    await finish($, run.id, 'stopped', 'its pipeline has no stage ' + pass.stage)

    return true
  }

  // A pass at work that this copy of the module did not start was started
  // by one a reload replaced: what it waited on went with it.
  if (pass.state === 'starting' || (pass.state === 'working' && !launched.has(passKey(run, pass)))) {
    await launch($, run, pass, stage)

    return true
  }

  if (pass.state === 'working' && stage.mode === 'parallel') {
    return gather($, run, pass, stage)
  }

  if (pass.state === 'closed') {
    await judge($, run, pass, stage)

    return true
  }

  return false
}

/** Starts the work of a stage, as its mode says: its command, every team at once, or its orchestrator. */
const launch = async ($: Api, run: Run, pass: Pass, stage: StageDef): Promise<void> => {
  const at = await $.clock.now()

  launched.add(passKey(run, pass))

  if (stage.mode === 'command') {
    const jobs = commandsOf(config, stage)

    // Its start is the token of the command now at work: see runCommand.
    await mutate($, run.id, (held, now) =>
      logged(withPass(held, pass.id, item => ({ ...item, state: 'working', startedAt: at })), now, 'running: ' + (jobs.length === 0 ? 'nothing' : jobs.join(' ; '))),
    )
    // Not waited on: a suite may run for minutes, and the run is stopped meanwhile.
    void runCommand($, run.id, pass.id, at, stage, jobs, run.cwd)

    return
  }

  await mutate($, run.id, held => withPass(held, pass.id, item => ({ ...item, state: 'working' })))

  if (stage.mode === 'parallel') {
    await startParallel($, run, pass, stage)
  } else if (stage.mode === 'orchestrated') {
    await startOrchestrator($, run, pass, stage)
  } else {
    await mutate($, run.id, (held, now) =>
      withPass(held, pass.id, item => ({ ...item, state: 'closed', verdict: 'stop', endedAt: now, outcome: 'is the design lead\'s, which a run does not go back to' })),
    )
  }
}

/** Whether a command stage runs the project's tests, which settle every task when they pass. */
const isSuite = (stage: StageDef): boolean => stage.run === '' || (stage.isBuiltin && stage.name === 'tests')

/**
 * Runs the commands of a command stage one after the other (two suites at
 * once may fight over a build folder or a port) and closes its pass: it
 * passes when each exits 0. token is the pass's start as the command began:
 * a result that comes once the pass was started again (after a reload) or
 * is over is dropped. They run in the run's folder: cwd, its worktree, or
 * the session's folder when empty.
 */
const runCommand = async ($: Api, runId: string, passId: number, token: number, stage: StageDef, jobs: readonly string[], cwd: string): Promise<void> => {
  const ran: { command: string; exitCode: number | null; output: string }[] = []

  for (const command of jobs) {
    try {
      const done = await $.process.run(['sh', '-c', command], { timeoutMs: config.test.timeoutSeconds * 1000, ...runIn(cwd) })

      ran.push({ command, exitCode: done.exitCode, output: [done.stdout, done.stderr].filter(part => part.trim() !== '').join('\n') })
    } catch (error) {
      ran.push({ command, exitCode: null, output: 'The command did not finish within ' + config.test.timeoutSeconds + ' s, or could not start: ' + (error instanceof Error ? error.message : String(error)) })
    }
  }

  const failed = ran.find(one => one.exitCode !== 0)
  const exitCode = failed === undefined ? 0 : failed.exitCode
  const isPassed = jobs.length > 0 && failed === undefined
  const output = ran.map(one => '$ ' + one.command + '\n' + (one.output.trim() === '' ? '(no output)' : one.output.trim()) + '\n[exit ' + (one.exitCode ?? 'none') + ']').join('\n\n')
  const ending = jobs.length === 0 ? 'had nothing to run' : isPassed ? 'passed' : exitCode === null ? 'did not finish' : 'failed (exit ' + exitCode + ')'
  const said = jobs.length === 0 ? undefined : await tell($, runId, stage.name + '-output', [['Output', output]])

  await mutate($, runId, (run, at) => {
    const pass = run.passes.find(item => item.id === passId)

    if (run.id !== runId || run.phase !== 'running' || pass === undefined || pass.state !== 'working' || pass.startedAt !== token) {
      return run
    }

    return logged(
      {
        ...withPass(run, passId, item => ({
          ...item,
          state: 'closed',
          verdict: jobs.length === 0 ? 'stop' : isPassed ? 'pass' : 'fail',
          endedAt: at,
          report: cutEnd(output, REPORT_LIMIT),
          fix: isPassed ? '' : cutEnd(output, REPORT_LIMIT),
          outcome: ending,
        })),
        // What fails is the orchestrator's to sort, task by task, once the run is back with it.
        tasks: isPassed && isSuite(stage) ? run.tasks.map(task => ({ ...task, verdict: 'green' })) : run.tasks,
        tests: jobs.length === 0 ? run.tests : { at, command: ran.map(one => one.command).join(' ; '), exitCode },
      },
      at,
      stage.name + ' ' + ending,
      said,
    )
  })
}

type Plan = { team: Team; angle: Angle | null; label: string }

/** The agents of a stage with no orchestrator: one per angle of each team that is on, or its most where it has none. */
const plansOf = (run: Run, pass: Pass, stage: StageDef): Plan[] => {
  const round = roundOf(run, pass)

  return teamsAt(config, stage.name).flatMap((team): Plan[] =>
    team.angles.length > 0
      ? team.angles.slice(0, team.max).map(angle => ({ team, angle, label: team.name + ':' + angle.name + round }))
      : Array.from({ length: team.max }, (_, index) => ({ team, angle: null, label: team.name + '-' + (index + 1) + round })),
  )
}

/**
 * Starts every agent of a stage with no orchestrator, each on the same
 * input, and records each as it starts. One the run already records for
 * this pass (started before a reload of the mod) is not started again.
 */
const startParallel = async ($: Api, run: Run, pass: Pass, stage: StageDef): Promise<void> => {
  const spec = await readSpec($, run)
  const input = inputOf(run, pass)

  for (const plan of plansOf(run, pass, stage).filter(item => !run.workers.some(worker => worker.pass === pass.id && worker.label === item.label))) {
    const prompt = stageBrief(run, spec, stage, plan.angle, input)
    const started = await spawnNow($, { type: 'atelier:' + agentName(plan.team), description: 'atelier ' + plan.label + ' (' + run.id + ')', prompt, cwd: run.cwd })
    const given = await tell($, run.id, plan.label, [['Instructions', teamPrompt(plan.team, config)], ['Message', prompt]])

    await mutate($, run.id, (held, at) =>
      logged(
        { ...held, workers: [...held.workers, workerOf({ id: started.agentId ?? '', team: plan.team.name, stage: stage.name, label: plan.label, pass: pass.id, why: started.deny }, at)] },
        at,
        plan.label + (started.agentId === undefined ? ' did not start: ' + started.deny : ' started'),
        given,
      ),
    )
  }

  // A stage none of whose teams is on any more (the config was read again) has nobody to wait on.
  if (!(await read($, runsAtom)).find(item => item.id === run.id)?.workers.some(worker => worker.pass === pass.id)) {
    await mutate($, run.id, (held, at) =>
      withPass(held, pass.id, item => (item.state === 'working' ? { ...item, state: 'closed', verdict: 'stop', endedAt: at, outcome: 'has no team on' } : item)),
    )
  }
}

/**
 * Starts the orchestrator of a stage, or wakes the one it had. When a later
 * stage sends the run back here, the orchestrator that worked this stage is
 * woken with what came back: its context holds the tasks, which agent holds
 * which and what each reported, which a new one would have to learn again.
 * A new one starts when there was none, or when the old one cannot be woken.
 */
const startOrchestrator = async ($: Api, run: Run, pass: Pass, stage: StageDef): Promise<void> => {
  // Recorded for this pass already: started before a reload of the mod.
  if (run.workers.some(worker => worker.team === 'orchestrator' && worker.pass === pass.id)) {
    return
  }

  const label = stage.name + ' orchestrator'
  const earlier = pass.from === '' ? undefined : run.workers.findLast(worker => worker.team === 'orchestrator' && worker.stage === stage.name && worker.id !== '')

  if (earlier !== undefined) {
    const message = backMessage(run, pass)

    if (await wakeNow($, earlier.id, message)) {
      const given = await tell($, run.id, label, [['Message', message]])

      await mutate($, run.id, (held, at) =>
        logged(
          {
            ...held,
            workers: held.workers.map(worker =>
              worker.id === earlier.id ? { ...worker, status: 'running', endedAt: null, runs: worker.runs + 1, pass: pass.id } : worker,
            ),
          },
          at,
          label + ' woken with what ' + pass.from + ' sent back',
          given,
        ),
      )

      return
    }
  }

  const spec = await readSpec($, run)
  const prompt = orchestratorBrief(run, stage, spec, inputOf(run, pass), config)
  const started = await spawnNow($, { type: 'atelier:' + orchestratorName(stage), description: 'atelier ' + label + ' (' + run.id + ')', prompt, cwd: run.cwd })
  const agentId = started.agentId
  const given = agentId === undefined ? undefined : await tell($, run.id, label, [['Instructions', orchestratorPrompt(config, stage)], ['Message', prompt]])

  await mutate($, run.id, (held, at) => {
    const recorded = { ...held, workers: [...held.workers, workerOf({ id: agentId ?? '', team: 'orchestrator', stage: stage.name, label, pass: pass.id, why: started.deny }, at)] }

    return agentId === undefined
      ? logged(
          withPass(recorded, pass.id, item => (item.state === 'working' ? { ...item, state: 'closed', verdict: 'stop', endedAt: at, outcome: 'could not start its orchestrator: ' + started.deny } : item)),
          at,
          label + ' did not start: ' + started.deny,
        )
      : logged(recorded, at, label + ' started' + (earlier === undefined ? '' : ' (the one before could not be woken)'), given)
  })
}

/** One agent's part of a stage's report, under its label. */
const partOf = (worker: Worker, report: string): string =>
  '### ' + worker.label +
  (worker.status === 'done' ? '' : ' (' + (worker.id === '' ? 'did not start' : worker.report === '' ? 'no report' : worker.status) + ')') +
  '\n\n' + (report !== '' ? report : worker.status === 'done' ? '(nothing beyond what it sorted)' : '(no report)')

/**
 * Watches the agents of a stage with no orchestrator: one past the time a
 * team waits is given up on, and once none is at work the stage's reports
 * are sorted and its pass closed. Says whether it moved anything.
 */
const gather = async ($: Api, run: Run, pass: Pass, stage: StageDef): Promise<boolean> => {
  const workers = run.workers.filter(worker => worker.pass === pass.id)
  const now = await $.clock.now()
  const late = workers.filter(worker => worker.status === 'running' && now - worker.startedAt > config.agentTimeoutMinutes * 60_000).map(worker => worker.id)

  if (late.length > 0) {
    await mutate($, run.id, (held, at) =>
      logged(
        { ...held, workers: held.workers.map(worker => (late.includes(worker.id) && worker.status === 'running' ? { ...worker, status: 'failed', endedAt: at } : worker)) },
        at,
        workers.filter(worker => late.includes(worker.id)).map(worker => worker.label).join(', ') + ': no report after ' + config.agentTimeoutMinutes + ' minutes',
      ),
    )

    return true
  }

  if (workers.length === 0 || workers.some(worker => worker.status === 'running')) {
    return false
  }

  const done = workers.filter(worker => worker.status === 'done')
  const parts = workers.map(worker => ({ worker, ...(worker.status === 'done' ? partsOf(stage, worker.report) : { report: worker.report, fix: '', decide: '' }) }))
  const under = (key: 'fix' | 'decide'): string =>
    parts.filter(part => part[key] !== '').map(part => '### ' + part.worker.label + '\n\n' + part[key]).join('\n\n')
  const fix = under('fix')
  const decide = under('decide')
  const verdict = done.length === 0 ? 'stop' : stage.sendsBack !== null && fix !== '' ? 'fail' : 'pass'

  await mutate($, run.id, (held, at) =>
    logged(
      withPass(held, pass.id, item =>
        item.state === 'working'
          ? {
              ...item,
              state: 'closed',
              verdict,
              endedAt: at,
              report: cutEnd(parts.map(part => partOf(part.worker, part.report)).join('\n\n'), REPORT_LIMIT),
              fix: cutEnd(fix, REPORT_LIMIT),
              decide: cutEnd(decide, REPORT_LIMIT),
              outcome: verdict === 'stop' ? 'got no report from its agents' : verdict === 'fail' ? 'found what is to fix' : 'passed',
            }
          : item,
      ),
      at,
      stage.name + ': ' + done.length + ' of ' + plural(workers.length, 'report') + ' in' + (verdict === 'fail' ? ', with what is to fix' : ''),
    ),
  )

  return true
}

/** The first word of an answer to a question on a stage's returns, as the engine reads it. */
const choiceOf = (answer: string | null | undefined): string => (answer ?? '').trim().split(/\s+/)[0]?.toLowerCase().replace(/[^a-z]/g, '') ?? ''

/**
 * Acts on the verdict of a stage: the run goes on to the next stage, goes
 * back to the one this stage sends back to, waits on the design lead, or
 * ends.
 */
const judge = async ($: Api, run: Run, pass: Pass, stage: StageDef): Promise<void> => {
  if (pass.verdict !== 'pass' && pass.verdict !== 'fail') {
    await finish($, run.id, 'stopped', stage.name + ' ' + (pass.outcome === '' ? 'could not go on' : pass.outcome))

    return
  }

  // What takes the person's decision now: the run waits on the lead's answer.
  if (stage.decisions === 'now' && pass.decide !== '' && pass.answer === '') {
    await ask($, run, pass, 'decisions')

    return
  }

  if (pass.verdict === 'pass') {
    await moveOn($, run, pass, 'passed')

    return
  }

  const back = stage.sendsBack

  if (back === null) {
    await finish($, run.id, 'stopped', stage.name + ' ' + (pass.outcome === '' ? 'failed' : pass.outcome) + ', and nothing in the run can fix it: it sends nothing back')

    return
  }

  if (!orderOf(run).some(item => item.name === back.to)) {
    await finish($, run.id, 'stopped', stage.name + ' sends back to ' + back.to + ', which this run does not go through')

    return
  }

  const used = run.returns[stage.name] ?? 0
  const allowed = back.rounds + (run.granted[stage.name] ?? 0)

  if (used < allowed) {
    await sendBack($, run, pass, back, allowed)

    return
  }

  const choice = back.then === 'ask' ? choiceOf(run.questions.findLast(question => question.pass === pass.id && question.about === 'then')?.answer) : back.then

  if (choice === 'continue') {
    await moveOn($, run, pass, 'still found what is to fix with its ' + plural(used, 'return') + ' to ' + back.to + ' used; the run went on')
  } else if (choice === 'stop') {
    await finish($, run.id, 'stopped', stage.name + ' still ' + (stage.mode === 'command' ? 'fails' : 'finds what is to fix') + ' after ' + plural(used, 'return') + ' to ' + back.to)
  } else {
    await ask($, run, pass, 'then')
  }
}

/** The run goes on past a stage: to the next one, or to its end after the last. */
const moveOn = async ($: Api, run: Run, pass: Pass, outcome: string): Promise<void> => {
  const next = nextAfter(run, pass.stage)

  await mutate($, run.id, (held, at) => {
    if (held.phase !== 'running') {
      return held
    }

    // The returns this stage sent are over once it is past.
    const past = { ...over(held, pass.id, at, outcome), returning: held.returning.filter(item => item.from !== pass.stage) }

    return next === undefined ? past : entered(past, next.name, at)
  })

  if (next === undefined) {
    await finish($, run.id, 'done', '')
  }
}

/** A stage sends the run back to an earlier one, with what it found to fix and what the person decided. */
const sendBack = async ($: Api, run: Run, pass: Pass, back: SendsBack, allowed: number): Promise<void> => {
  await mutate($, run.id, (held, at) => {
    if (held.phase !== 'running') {
      return held
    }

    const round = (held.returns[pass.stage] ?? 0) + 1
    const sent = pass.fix + (pass.answer === '' ? '' : '\n\nThe person decided: ' + pass.answer)
    const marked = {
      ...over(held, pass.id, at, 'sent back to ' + back.to + ', round ' + round + ' of ' + allowed),
      returns: { ...held.returns, [pass.stage]: round },
      returning: [...held.returning.filter(item => item.from !== pass.stage), { from: pass.stage, to: back.to, round, rounds: allowed }],
    }

    return entered(marked, back.to, at, pass.stage, sent)
  })
}

/**
 * Asks the design lead what a stage cannot settle alone: whether to retry,
 * continue or stop once its returns are used (then), or the person's
 * decisions it keeps until they are taken (decisions). The run waits on the
 * answer, which mcp__atelier__answer brings.
 */
const ask = async ($: Api, run: Run, pass: Pass, about: 'then' | 'decisions'): Promise<void> => {
  const stage = run.stages.find(item => item.name === pass.stage)
  const back = stage?.sendsBack ?? null
  const used = run.returns[pass.stage] ?? 0
  const text =
    about === 'then'
      ? pass.stage + ' still ' + (stage?.mode === 'command' ? 'fails' : 'finds what is to fix') + ', with the ' + plural(used, 'return') + ' to ' + (back?.to ?? 'an earlier stage') + ' it has used. What it found:\n\n' + cutEnd(pass.fix, 6_000)
      : pass.stage + ' keeps what takes the person\'s decision, and the run waits on it:\n\n' + cutEnd(pass.decide, 6_000)
  const id = await addQuestion($, run.id, { text, about, pass: pass.id }, held => withPass(held, pass.id, item => ({ ...item, state: 'asking' })))
  const message =
    'Run ' + run.id + (run.layer === '' ? '' : ', in layer ' + run.layer + ',') + ' waits on your answer to ' + id + '. ' + text + '\n\n' +
    (about === 'then'
      ? 'Answer retry (' + pass.stage + ' sends it back to ' + (back?.to ?? 'the earlier stage') + ' once more), continue (the run goes on past ' + pass.stage + ', and what is left reaches you in its last message) or stop (the run ends here). Ask the person unless they already said, then call mcp__atelier__answer with question_id "' + id + '" and an answer that starts with that word; what follows it goes to the teams with a retry.'
      : 'Ask the person, then call mcp__atelier__answer with question_id "' + id + '" and their decisions: they go on with the run, to the stages after ' + pass.stage + (back === null ? '' : ' and back to ' + back.to + ' with what is to fix') + '.')
  const given = await tell($, run.id, id, [['Message to the design lead', message]])

  await mutate($, run.id, (held, at) => logged(held, at, id + ' asked: ' + text.slice(0, 120), given))
  outbox.push(message)
}

/**
 * Ends one run, once: every pass is over, its last message goes to the
 * design lead and into report.md, and every call of its orchestrators that
 * waits is freed. The other runs go on. why says why it stopped; empty when
 * it is done.
 */
const finish = async ($: Api, runId: string, phase: 'done' | 'stopped', why: string): Promise<void> => {
  const at = await $.clock.now()
  const seen: { run: Run | null } = { run: null }

  await update($, runsAtom, runs => keptOf(runs.map(run => {
    if (run.id !== runId || run.phase !== 'running') {
      return run
    }

    seen.run = logged(
      {
        ...run,
        phase,
        passes: run.passes.map(pass => (pass.state === 'over' ? pass : { ...pass, state: 'over', endedAt: pass.endedAt ?? at })),
        returning: [],
        // A question nobody answered is moot once the run is over.
        questions: run.questions.map(question => (question.answer === null ? { ...question, answer: '(the run ended first)' } : question)),
      },
      at,
      phase === 'done' ? 'run done' : 'run stopped: ' + why,
    )

    return seen.run
  })))

  const run = seen.run

  if (run === null) {
    return
  }

  const path = RUNS + '/' + run.id + '/report.md'
  // A run in a layer: its work committed there when it is done, and said so.
  const message = endMessage(run, why, path, run.layer === '' ? '' : await closeLayer($, run))

  await $.fs.write(inSession(path), '# Run ' + run.id + '\n\n' + message + '\n').catch(() => undefined)
  const given = await tell($, run.id, 'last message', [['Message to the design lead', message]])

  await mutate($, run.id, (held, now) => logged(held, now, 'last message sent to the design lead', given))
  outbox.push(message)

  // The agents of this run not started or woken yet are not: the run is over.
  for (let job = takeFor(spawnQueue, run.id); job !== undefined; job = takeFor(spawnQueue, run.id)) {
    job.settle({ deny: 'the run ended first' })
  }

  for (let job = takeFor(wakeQueue, run.id); job !== undefined; job = takeFor(wakeQueue, run.id)) {
    job.settle(false)
  }

  // Every call of this run's orchestrators that waits ends: it reads the stop. Another run's waits on.
  for (const [id, waiter] of [...reportWaiters]) {
    if (waiter.run === run.id) {
      reportWaiters.delete(id)
      waiter.resolve({ status: 'stopped', text: '' })
    }
  }

  for (const [id, waiter] of [...answerWaiters]) {
    if (waiter.run === run.id) {
      answerWaiters.delete(id)
      waiter.resolve(phase === 'stopped' ? STOPPED : OVER)
    }
  }

  void refreshChanges($, run.id).catch(() => undefined)
}

/** Resolves with the next report of an agent of a run, or with a timeout once the team's wait is over. */
const waitReport = ($: Api, runId: string, agentId: string): Promise<Report> => {
  const stop = new AbortController()

  const waiting = new Promise<Report>(resolve => {
    reportWaiters.set(agentId, {
      run: runId,
      resolve: report => {
        stop.abort()
        resolve(report)
      },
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
  '### ' + label + (taskIds.length === 0 ? '' : ' (' + taskIds.join(', ') + ')') + ': ' +
  (report.status === 'timeout' ? 'no report after ' + config.agentTimeoutMinutes + ' minutes' : report.status) +
  (report.text === '' ? '' : '\n' + tail(report.text, 8000))

/** What each team that writes owns in this run: its globs and the files its tasks name. */
const zonesOf = (run: Run): Zone[] =>
  orderOf(run)
    .flatMap(stage => teamsAt(config, stage.name).filter(writes))
    .map(team => ({
      team: team.name,
      globs: [...team.paths, ...run.tasks.flatMap(task => task.paths[team.name] ?? [])],
    }))

type TaskInput = { tasks: Task[] } | { problem: string }

/**
 * The tasks of a start call, checked: each needs a title and a contract, its
 * id is its own, and its paths name teams of the project that take tasks
 * (those that write at a stage with an orchestrator). A built-in team takes
 * part in every task, a team of the project's in those that name it.
 */
const tasksOf = (value: unknown): TaskInput => {
  const takers = taskTeamsOf(config)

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
      if (!takers.some(team => team.name === name)) {
        return { problem: 'Task ' + id + ' gives paths to "' + name + '", which is no team of this project that takes tasks. Those that do: ' + takers.map(team => team.name).join(', ') + '.' }
      }

      paths[name] = texts(files)
    }

    // Where each toolchain has its testers, a task says which write its tests.
    const testers = testersOf(takers)

    if (testers.length > 0 && !takers.some(team => team.name === 'testers') && !testers.some(team => paths[team.name] !== undefined)) {
      return { problem: 'Task ' + id + ' names no tester team: give it the test files of the one whose toolchain it touches, among ' + testers.map(team => team.name).join(', ') + '.' }
    }

    tasks.push({
      id,
      title,
      contract,
      paths,
      sides: Object.fromEntries(takers.filter(team => team.isBuiltin || paths[team.name] !== undefined).map(team => [team.name, 'pending' as Side])),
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
  'Tests: ' + (testCommandsOf(config).length === 0 ? 'no command known (test.command in ' + CONFIG_PATH + ')' : testCommandsOf(config).join(' ; '))

/** A stage as the status names it: who works in it, what it sends back and what it keeps. */
const stageWords = (stage: StageDef): string => {
  const back = stage.sendsBack

  return (
    stage.name + ' (' +
    { lead: 'the design lead', orchestrated: 'an orchestrator', parallel: 'its teams at once', command: 'a command' }[stage.mode] +
    (back === null ? '' : ', back to ' + back.to + ' ' + (back.rounds === 1 ? 'once' : back.rounds + ' times') + ', then ' + back.then) +
    (stage.decisions === null ? '' : ', decisions ' + (stage.decisions === 'now' ? 'at once' : 'at the end')) +
    ')'
  )
}

/** Whether a team's stage is in the pipeline, as one its agents work at. */
const isInForce = (team: Team): boolean => team.max > 0 && config.stages.some(stage => stage.name === team.stage && stage.mode !== 'command')

/**
 * What a command that read the config again answers with: the config in
 * force and the tests, and no more. /atelier status has the rest.
 */
const configBrief = (): string => [...configLines(false), testsLine()].join('\n')

/** What came of one time a stage worked, in a few words. */
const passWords = (pass: Pass): string =>
  pass.stage + ' ' + (pass.state === 'over' || pass.state === 'closed' ? (pass.outcome !== '' ? pass.outcome : pass.verdict === null ? 'cut short' : pass.verdict) : pass.state === 'asking' ? 'waiting on an answer' : 'at work')

/** Where a run stands, in full: its stages so far, its tasks, its tests, its agents and its questions. */
const runLines = (run: Run, now: number): string[] => {
  const running = run.workers.filter(worker => worker.status === 'running')

  return [
    'Run ' + run.id + ' (' + run.specPath + ')' + (run.layer === '' ? '' : ', in layer ' + run.layer + ' on the branch ' + run.branch) + ': ' + (run.phase === 'running' ? 'at ' : '') + whereOf(run) + ', started ' + ago(now - run.startedAt) + ' ago.',
    ...(run.passes.length === 0 ? [] : ['  So far: ' + run.passes.map(passWords).join('; ') + '.']),
    ...run.tasks.map(
      task =>
        '  ' + task.id + ' ' + task.title + ': ' + columnOf(task) + ' (' +
        Object.entries(task.sides).map(([team, side]) => team + ' ' + side).join(', ') + ', ' + task.verdict +
        (task.rounds > 0 ? ', ' + plural(task.rounds, 'round') + ' of feedback' : '') + ')' + (task.note === '' ? '' : ' - ' + task.note),
    ),
    ...(run.tests === null ? [] : ['  Last tests: ' + (run.tests.exitCode === null ? 'did not finish' : 'exit ' + run.tests.exitCode) + ', ' + ago(now - run.tests.at) + ' ago.']),
    '  Agents running: ' + (running.length === 0 ? 'none' : running.map(worker => worker.label).join(', ')) + '.',
    ...run.questions.filter(item => item.answer === null).map(question => '  Question ' + question.id + ' waits for an answer: ' + question.text),
  ]
}

/** What the status says: the stack, each run under way, then the last run that ended, in short. */
const statusText = (isEnabled: boolean, focus: Focus | null, runs: readonly Run[], design: readonly Worker[], now: number, stack: readonly string[] = []): string => {
  const lines = [
    isEnabled ? IS_ON : 'atelier is off. /atelier on turns it on for this session.',
    'Subject: ' + (focus === null ? 'none set' : subjectOf(focus)),
    ...configLines(true),
    testsLine(),
    'Stages: ' + config.stages.map(stageWords).join(', '),
    'Teams: ' +
      config.teams
        .map(team => team.name + ' (' + team.stage + ', ' + (!isInForce(team) ? 'off' : team.min + '-' + team.max + (writes(team) ? ', writes' : ', reads')) + (team.model === '' ? '' : ', ' + team.model) + ', ' + team.effort + ')')
        .join('; '),
    ...stack,
  ]
  const reading = design.filter(agent => agent.status === 'running').length

  if (reading > 0) {
    lines.push(plural(reading, 'agent') + ' reading the design.')
  }

  const going = underWay(runs)
  const ended = runs.filter(run => run.phase !== 'running').at(-1)

  if (runs.length === 0) {
    lines.push('No run yet.')

    return lines.join('\n')
  }

  lines.push(
    going.length === 0 ? 'No run is under way.' : plural(going.length, 'run') + ' under way, ' + config.maxRuns + ' at most at once (max_runs):',
    ...going.flatMap(run => runLines(run, now)),
  )

  if (ended !== undefined) {
    const green = ended.tasks.filter(task => task.verdict === 'green').length

    lines.push(
      'The last run that ended:',
      'Run ' + ended.id + ' (' + ended.specPath + ')' + (ended.layer === '' ? '' : ', in layer ' + ended.layer + ' on the branch ' + ended.branch) + ': ' + whereOf(ended) + ', started ' + ago(now - ended.startedAt) + ' ago.',
      ...(ended.passes.length === 0 ? [] : ['  So far: ' + ended.passes.map(passWords).join('; ') + '.']),
      ...(ended.tasks.length === 0 ? [] : ['  ' + green + ' of ' + plural(ended.tasks.length, 'task') + ' green: ' + ended.tasks.map(task => task.id + ' ' + columnOf(task)).join(', ') + '.']),
    )
  }

  lines.push('Board: ' + BOARD_PATH + ' (/atelier board opens it).')

  return lines.join('\n')
}

/** The status as it stands now, for the command and the lead's tool alike. */
const statusOf = async ($: Api, now: number): Promise<string> => {
  const runs = await read($, runsAtom)

  return statusText(await read($, enabledAtom), await read($, focusAtom), runs, await read($, designAtom), now, await stackLines($, runs))
}

const USAGE = [
  'Usage: /atelier on | off | status | board | focus [#ref] [title] | init | edit | use [name] | save [name] | reload | stop [run|layer|all] | drop <layer> [force]',
  '  on      the main loop becomes the design lead for this session',
  '  board   opens the run\'s board in the browser',
  '  focus   sets what the band shows as the subject; alone, clears it',
  '  init    writes ' + CONFIG_PATH + ' from the toolchains found in the project; init force writes it again',
  '  edit    opens the workflow editor in the browser: the configs, and the run as a graph',
  '  use     lists your global configs; use <name> makes one the config of this repository, in every worktree that has no file of its own',
  '  save    save <name> keeps this project\'s config as a global one and uses it for this repository; with no project file, writes a starter',
  '  reload  reads the config again',
  '  stop    stops the run under way; with several, stop <run id or layer> stops one, stop all stops them all, and stop alone lists them. The last message of each reaches the design lead; an orchestrator at work ends at its next tool call',
  '  drop    drop <layer> removes the worktree of a layer of the stack, after its teardown, and keeps its branch; force removes it with uncommitted changes',
].join('\n')

/** Where the orchestrator that calls one of its tools works: its run, the pass under way and its stage. */
type Seat = { run: Run; pass: Pass; stage: StageDef }

/** The orchestrator's seat, while its stage is the one at work; else why it may not act. */
const seatOf = async ($: Api, agentId: string | undefined): Promise<Seat | string> => {
  // Its run is the one whose orchestrators hold its id.
  const run = (await read($, runsAtom)).find(item => item.workers.some(worker => worker.id === agentId && worker.team === 'orchestrator'))
  const caller = run?.workers.find(worker => worker.id === agentId && worker.team === 'orchestrator')

  if (run === undefined || agentId === undefined || caller === undefined) {
    return 'Only the orchestrator of a stage of a run calls this tool.'
  }

  if (run.phase !== 'running') {
    return run.phase === 'stopped' ? STOPPED : OVER
  }

  const pass = run.passes.at(-1)
  const stage = run.stages.find(item => item.name === pass?.stage)

  return pass === undefined || stage === undefined || pass.id !== caller.pass || pass.state !== 'working'
    ? 'Your stage is over: the run has moved on. End now with a short final report.'
    : { run, pass, stage }
}

/**
 * The spec of a run, read in the session's folder, where it is. An agent of a
 * run in a worktree is given its absolute path: the file is not in the worktree.
 */
const readSpec = async ($: Api, run: Run): Promise<Spec> => {
  const path = run.cwd === '' || run.specPath.startsWith('/') ? run.specPath : normalize(rootOf() + '/' + run.specPath)

  try {
    return { text: await $.fs.read(inSession(run.specPath)), path }
  } catch {
    return { text: '(the spec at ' + path + ' could not be read)', path }
  }
}

/** Starts one agent of a team of the orchestrator's stage, on tasks or on a note, and waits for its report. */
const runAgent = async ($: Api, seat: Seat, team: Team, label: string, taskIds: readonly string[], prompt: string): Promise<string> => {
  const { run, pass } = seat
  const ids = [...taskIds]
  const started = await startAgent(run.id, {
    type: 'atelier:' + agentName(team),
    description: 'atelier ' + label + (ids.length === 0 ? '' : ' on ' + ids.join(', ')) + ' (' + run.id + ')',
    prompt,
    cwd: run.cwd,
  })
  const agentId = started.agentId

  if (agentId === undefined) {
    await mutate($, run.id, (current, at) => logged(withSide(current, team.name, ids, 'failed'), at, label + ' did not start'))

    return reportBlock(label, ids, { status: 'failed', text: 'did not start: ' + started.deny })
  }

  const waiting = waitReport($, run.id, agentId)
  const given = await tell($, run.id, label, [['Instructions', teamPrompt(team, config)], ['Message', prompt]])

  await mutate($, run.id, (current, at) =>
    logged(
      {
        ...withSide(current, team.name, ids, 'working'),
        workers: [...current.workers, workerOf({ id: agentId, team: team.name, stage: team.stage, label, taskIds: ids, pass: pass.id }, at)],
      },
      at,
      label + ' started' + (ids.length === 0 ? '' : ' on ' + ids.join(', ')),
      given,
    ),
  )

  // The run ended while the agent was being started: its end freed the waits before this one, and frees this one too.
  const waiter = reportWaiters.get(agentId)

  if (waiter !== undefined && (await read($, runsAtom)).find(item => item.id === run.id)?.phase !== 'running') {
    reportWaiters.delete(agentId)
    waiter.resolve({ status: 'stopped', text: '' })
  }

  const report = await held($, waiting)

  await mutate($, run.id, current => withSide(current, team.name, ids, sideAfter(report)))

  return reportBlock(label, ids, report)
}

/** Whether an earlier version stored the run: it has no passes. */
const isOld = (run: Run): boolean => !Array.isArray((run as Partial<Run>).passes)

/** A stage of an earlier version's pipeline, as this one reads it. */
type OldStage = Partial<StageDef> & { name: string; kind?: string }

/**
 * A run an earlier version stored, as this one reads it, for the board and
 * the status to show. This version cannot take one on that was under way:
 * it is marked stopped. What its check stages reported is kept, as passes.
 */
const upgraded = (stored: Run, at: number): Run => {
  const old = stored as unknown as Record<string, unknown> & { phase: string; stage?: string; stages?: OldStage[]; reviews?: { label: string; status: string; text: string; stage?: string }[] }
  const reviews = Array.isArray(old.reviews) ? old.reviews : []
  const isUnderWay = old.phase !== 'done' && old.phase !== 'stopped'
  // A run stored before stages were a list went through design, build and review.
  const stages: StageDef[] = Array.isArray(old.stages)
    ? old.stages.map(stage => ({
        name: stage.name,
        isBuiltin: stage.isBuiltin ?? false,
        description: stage.description ?? '',
        mode: stage.mode ?? (stage.kind === 'design' ? 'lead' : stage.kind === 'build' ? 'orchestrated' : 'parallel'),
        orchestrator: null,
        run: stage.run ?? '',
        sendsBack: null,
        decisions: stage.kind === 'check' ? 'end' : (stage.decisions ?? null),
      }))
    : DEFAULT_CONFIG.stages.filter(stage => stage.name !== 'tests')
  const readAt = [...new Set(reviews.map(review => (typeof review.stage === 'string' ? review.stage : 'review')))]
  const passes: Pass[] = readAt.map((stage, index) => {
    const mine = reviews.filter(review => (review.stage ?? 'review') === stage)
    const sorted = mine.map(review => ({ label: review.label, ...sortReport(review.text) }))

    return {
      id: index + 1,
      stage,
      state: 'over',
      verdict: 'pass',
      startedAt: stored.startedAt,
      endedAt: null,
      from: '',
      sent: '',
      report: mine.map(review => '### ' + review.label + ' (' + review.status + ')\n\n' + (sortReport(review.text).rest || '(nothing beyond what it sorted)')).join('\n\n'),
      fix: sorted.filter(part => part.fix !== '').map(part => '### ' + part.label + '\n\n' + part.fix).join('\n\n'),
      decide: sorted.filter(part => part.decide !== '').map(part => '### ' + part.label + '\n\n' + part.decide).join('\n\n'),
      answer: '',
      outcome: 'read by an earlier version',
    }
  })
  const { reviews: _reviews, checks: _checks, maxRounds: _rounds, ...rest } = old
  const run: Run = {
    ...(rest as unknown as Run),
    phase: isUnderWay ? 'stopped' : (old.phase as Phase),
    stage: typeof old.stage === 'string' ? old.stage : (old.phase === 'review' || old.phase === 'check') ? 'review' : 'build',
    stages,
    passes,
    returns: {},
    granted: {},
    returning: [],
    workers: stored.workers.map(worker => ({ ...worker, pass: 0, report: '' })),
    tests: stored.tests === null ? null : { at: stored.tests.at, command: stored.tests.command, exitCode: stored.tests.exitCode },
    base: stored.base ?? null,
    // Before worktrees: it worked in the session's folder.
    layer: '',
    cwd: '',
    branch: '',
  }

  return isUnderWay
    ? logged(run, at, 'stopped as atelier loaded: an earlier version started this run, and this one cannot take it on. Start a new run from its spec.')
    : run
}

/**
 * A run stored before 0.3.0 has no place: it worked in the session's
 * folder. It reads so, with the rest of it as it was.
 */
const placed = (run: Run): Run => {
  const stored = run as Partial<Run>

  return typeof stored.layer === 'string' && typeof stored.cwd === 'string' && typeof stored.branch === 'string'
    ? run
    : { ...run, layer: stored.layer ?? '', cwd: stored.cwd ?? '', branch: stored.branch ?? '' }
}

/**
 * The path as folder names it, links resolved where the file exists, or
 * where its folder does for a file not written yet; null when it is
 * outside. A relative path is folder's.
 */
const pathIn = async ($: Api, folder: string, path: string): Promise<string | null> => {
  const full = path.startsWith('/') ? path : folder.replace(/\/+$/, '') + '/' + path
  const real = async (name: string): Promise<string | undefined> => (await $.fs.stat(name, { resolve: true }).catch(() => undefined))?.realPath
  const root = await real(folder)
  const at = full.lastIndexOf('/')
  const target = (await real(full)) ?? (at <= 0 ? undefined : await real(full.slice(0, at)).then(parent => (parent === undefined ? undefined : parent + full.slice(at))))

  // Neither has a real path: the spelling is judged.
  return root !== undefined && target !== undefined ? relativeTo(root, target) : relativeTo(folder, full)
}

/**
 * The file tools whose asks atelier answers for a run's agents, with the key
 * of their input that names the path. Glob and Grep with none search the
 * agent's folder.
 */
const FILE_ASKS: Readonly<Record<string, { key: string; isWrite: boolean; isOptional: boolean }>> = {
  Read: { key: 'file_path', isWrite: false, isOptional: false },
  Glob: { key: 'path', isWrite: false, isOptional: true },
  Grep: { key: 'path', isWrite: false, isOptional: true },
  Edit: { key: 'file_path', isWrite: true, isOptional: false },
  Write: { key: 'file_path', isWrite: true, isOptional: false },
  NotebookEdit: { key: 'notebook_path', isWrite: true, isOptional: false },
}

/**
 * The permission modes that accept an edit without asking: acceptEdits, and
 * bypassPermissions. Under default and plan the person asked to be asked;
 * dontAsk refuses what no rule allowed, and auto has its classifier judge:
 * an allow of atelier's would overrule either.
 */
const ACCEPTS_EDITS: readonly string[] = ['acceptEdits', 'bypassPermissions']


export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // Before anything else: every path and process of the module is the session's folder's.
    const folder = e.cwd !== '' ? e.cwd : await $.session.cwd()

    sessionFolder = folder.length > 1 ? folder.replace(/\/+$/, '') : folder
    await $.command.register({
      name: 'atelier',
      description: 'Turn the software factory on or off, open its board, set the subject, edit its workflow, stop a run, drop a layer',
      argumentHint: '[on|off|status|board|focus|init|edit|use|save|reload|stop|drop]',
    })
    // A session with atelier off does not go through the project's files.
    await loadConfig($, await read($, enabledAtom))
    await registerAgents($)
    const at = await $.clock.now()

    // The one run an earlier version stored becomes the first of the runs.
    const stored = await read($, oldRunAtom)

    if (stored !== null) {
      await update($, runsAtom, runs => (runs.some(run => run.id === stored.id) ? runs : [...runs, stored]))
      await update($, oldRunAtom, () => null)
    }

    await update($, runsAtom, runs => keptOf(runs.map(run => (isOld(run) ? upgraded(run, at) : placed(run)))))
    // The next question's id follows every one the runs hold.
    const numbers = (await read($, runsAtom)).flatMap(run => run.questions.map(question => Number.parseInt(question.id.replace(/^\D+/, ''), 10) || 0))

    await update($, askedAtom, count => Math.max(count, ...numbers))
    // The one place agents are started, the lead is written to and the run
    // moves on from: see drain and advance.
    $.clock.every(250, () => {
      void drain($)
      void advance($)
    })
    // While runs are under way, the board follows what each changes.
    $.clock.every(10_000, () => {
      void refreshRuns($).catch(() => undefined)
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
      description: 'Starts an atelier run from a spec the person has agreed to. The run goes through the stages of the workflow in their order, the atelier moving it from one to the next: a stage with an orchestrator, which dispatches its teams on the tasks; a stage whose teams all work at once on the same input; a command, such as the tests. A stage may send the run back to an earlier one with what it found to fix. Takes the tasks where a stage with an orchestrator has teams that write, and the spec alone otherwise. Inside a git repository the run works in a layer of the session\'s stack: a git worktree and a branch of its own, new unless layer names one to work in again. Several runs may be under way at once, one per layer, up to max_runs; a layer whose run is under way takes no second one. Returns as soon as the run has started; it goes on in the background.',
      inputSchema: {
        type: 'object',
        properties: {
          spec_path: { type: 'string', description: 'The spec file, usually .atelier/specs/<slug>.md.' },
          tasks: {
            type: 'array',
            description: 'The interface contract, one entry per task: a unit every team can do alone. Left out where no stage hands out tasks.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Short and unique: T1, T2.' },
                title: { type: 'string' },
                contract: { type: 'string', description: 'What every team works from: the names, the signatures, the behaviour, the errors and edge cases.' },
                paths: {
                  type: 'object',
                  description: 'The files of the task each team that writes owns, by team name: { "implementers": ["src/retry.ts"], "testers": ["tests/retry.test.ts"] }. No other team writes them. A team of the project\'s own takes part in the task only when it is named here.',
                  additionalProperties: { type: 'array', items: { type: 'string' } },
                },
              },
              required: ['title', 'contract'],
              additionalProperties: false,
            },
          },
          on: {
            type: 'string',
            description: 'Inside a git repository: the layer of the stack the new run\'s layer is stacked on, by its name, or base for the session\'s own branch. Default: the layer made last in this session; base when there is none. Not with layer.',
          },
          layer: {
            type: 'string',
            description: 'The name of a layer of the stack to work in again, to fix it: the run works in that layer\'s worktree and on its branch, and makes no new layer. Not with on.',
          },
        },
        required: ['spec_path'],
        additionalProperties: false,
      },
    })
    await $.tool.register({
      name: 'status',
      description: 'Says where atelier stands: the subject, the stack, then each run under way (the stage it is at and a return under way, each task, the agents running and the questions waiting), then the last run that ended.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    })
    await $.tool.register({
      name: 'answer',
      description: 'Answers a question of a run by its id, whichever run asked it: one an orchestrator sent up, which it waits on, or one the run itself asks, which it waits on before it goes on.',
      inputSchema: {
        type: 'object',
        properties: { question_id: { type: 'string' }, answer: { type: 'string' } },
        required: ['question_id', 'answer'],
        additionalProperties: false,
      },
    })

    // The orchestrators' tools: in their tool lists from their first request.
    await $.tool.register({
      name: 'dispatch',
      isDeferred: false,
      description: 'Starts agents of one team of your stage, or of all, and returns each agent\'s report once all have finished. A team that writes works on tasks, shared out among its agents; one that reads is given your note.',
      inputSchema: {
        type: 'object',
        properties: {
          team: { type: 'string', description: 'A team of your stage, or all (the default): the teams that write, each on the tasks it takes part in; every team where none writes.' },
          task_ids: { type: 'array', items: { type: 'string' }, description: 'For the teams that write. Default: every task.' },
          agents: { type: 'integer', description: 'How many agents each team gets, held within its min and max, and to one per task at most for a team that writes. Default: its max.' },
          notes: {
            type: 'object',
            description: 'By team name, what its agents are told beside the spec: for a team that reads, what to read and why; for one that writes, what it must know beside its tasks.',
            additionalProperties: { type: 'string' },
          },
        },
        additionalProperties: false,
      },
    })
    await $.tool.register({
      name: 'mark',
      isDeferred: false,
      description: 'Records a task as green, red or blocked, with a one-line note, on the board the person follows.',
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
      description: 'Wakes the agents that hold the given tasks, or the latest agents of a team that reads, with your message, and returns their new reports once all have finished.',
      inputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                team: { type: 'string', description: 'A team of your stage.' },
                task_ids: { type: 'array', items: { type: 'string' }, description: 'The tasks at fault, for a team that writes.' },
                message: { type: 'string', description: 'What failed and what the spec says. No code of another team.' },
              },
              required: ['team', 'message'],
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

    return next(e)
  })

  // The lead's tools are the main loop's alone, the orchestrators' their own.
  on('tool.offer', { tool: /^mcp__atelier__/ }, ($, e) => {
    const name = e.tool.replace('mcp__atelier__', '')
    const isLeads = ['focus', 'start', 'status', 'answer'].includes(name)

    return {
      isOffered: isLeads ? e.agentId === undefined : (e.subagentType ?? '').startsWith('atelier:orchestrator-'),
    }
  })

  // The model is offered the teams of the lead's stage alone; a run's agents
  // are the mod's to start, and each can still be woken with a message.
  on('agent.offer', { agent: /^atelier:/ }, ($, e) => ({
    isOffered: e.agentId !== undefined || leadTeamsOf(config).some(team => 'atelier:' + agentName(team) === e.agent),
  }))

  on('command.run', { command: 'atelier' }, async ($, e) => {
    const [verb = '', ...rest] = e.args.trim().split(/\s+/)
    const now = await $.clock.now()
    const status = (): Promise<string> => statusOf($, now)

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
      await refreshRuns($, true).catch(() => undefined)
      await publish($)
      const path = inSession(BOARD_PATH)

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
      const isWritten = isForced ? true : (await $.fs.write(inSession(CONFIG_PATH), source, { ifVersion: 0 })).isSet
      const seen = found.length === 0
        ? 'No toolchain was recognised in this project'
        : 'Found here: ' + found.map(toolchain => placeOf(toolchain) + ' (' + toolchain.manifest + ')').join('; ')

      if (isForced) {
        await $.fs.write(inSession(CONFIG_PATH), source)
      }

      await ignore($)
      await loadConfig($)
      await registerAgents($)

      return {
        text: isWritten
          ? [
              'Wrote ' + CONFIG_PATH + '. ' + seen + (found.length === 0 ? ': every key is at its default, and test.command is yours to set.' : '.'),
              ...problemLines(),
              ...(testCommandsOf(config).length === 0 ? [] : [testsLine()]),
            ].join('\n')
          : CONFIG_PATH + ' is already there; it was left as it is. ' + seen + '. /atelier init force writes the file again from that.',
      }
    }

    if (verb === 'edit') {
      // A server started before holds a start document that may be stale: it makes way.
      stopEditor()

      const cwd = inSession('')
      const found = await scanProject($).catch(() => [])
      const init = template(found)
      let version = ''

      try {
        const manifest: unknown = JSON.parse(await $.fs.read($.plugin.root + '/.claude-plugin/plugin.json'))

        version = typeof manifest === 'object' && manifest !== null && 'version' in manifest && typeof manifest.version === 'string' ? manifest.version : ''
      } catch {
        // The page shows no version.
      }

      const started = await editorStarted(
        $,
        startEditor(
          $,
          JSON.stringify({
            cwd,
            project: { path: cwd + '/' + CONFIG_PATH, init },
            globals: { dir: await globalDir($), chosen: await chosenGlobal($) },
            told: parseConfig(init).config,
            version,
          }),
        ),
      )

      if (started.url === undefined) {
        stopEditor()

        return {
          text:
            'The workflow editor could not start: ' + started.problem + '.' +
            (started.problem.includes('Node 22.18') ? '' : ' It needs Node 22.18 or later, as node on the PATH.'),
        }
      }

      const saving = 'Saving there writes the YAML: a run reads the config as it starts, and /atelier reload reads it now.'

      try {
        await $.process.run(['sh', '-c', '(xdg-open "$1" || open "$1") >/dev/null 2>&1 &', 'sh', started.url])
      } catch {
        return { text: 'Could not start a browser. The workflow editor is at ' + started.url + '\n' + saving }
      }

      return { text: 'The workflow editor is at ' + started.url + '\n' + saving }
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
      const own = await $.fs.read(inSession(CONFIG_PATH)).catch(() => null)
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
      const going = underWay(await read($, runsAtom))
      const which = rest.join(' ')
      const list = going.map(run => run.id + (run.layer === '' ? '' : ' (layer ' + run.layer + ')') + ', at ' + whereOf(run)).join('; ')

      if (going.length === 0) {
        return { text: 'No run is under way.' }
      }

      // With several under way, the person says which: by its id, by its layer, or all.
      const chosen =
        which === 'all' ? going : which === '' ? (going.length === 1 ? going : []) : going.filter(run => run.id === which || (run.layer !== '' && run.layer === which))

      if (chosen.length === 0) {
        return {
          text:
            (which === '' ? plural(going.length, 'run') + ' are under way: ' : 'No run under way is "' + which + '". Under way: ') + list +
            '. /atelier stop <run id or layer> stops one, /atelier stop all stops them all.',
        }
      }

      for (const run of chosen) {
        await finish($, run.id, 'stopped', 'the person stopped it')
      }

      return {
        text:
          (chosen.length === 1
            ? 'Run ' + chosen.map(run => run.id).join('') + ' is stopped: its last message goes to the design lead.'
            : 'Runs ' + chosen.map(run => run.id).join(', ') + ' are stopped: the last message of each goes to the design lead.') +
          ' An orchestrator at work ends at its next tool call; an agent mid-task finishes its turn.',
      }
    }

    if (verb === 'drop') {
      const name = rest[0] === undefined || rest[0] === 'force' ? '' : rest[0]
      const isForced = rest.slice(1).includes('force')
      const stack = await read($, stackAtom)
      const layer = stack.find(item => item.name === name)
      const names = stack.length === 0 ? 'This session\'s stack has no layer.' : 'The layers of this session\'s stack: ' + stack.map(item => item.name).join(', ') + '.'

      if (layer === undefined) {
        return { text: (name === '' ? 'Usage: /atelier drop <layer> [force]. ' : 'There is no layer "' + name + '". ') + names }
      }

      const run = underWay(await read($, runsAtom)).find(item => item.layer === layer.name)

      if (run !== undefined) {
        return { text: 'Run ' + run.id + ' is under way in layer ' + layer.name + ': nothing was removed. /atelier stop ' + layer.name + ' stops it first.' }
      }

      const above = stack.filter(item => item.on === layer.name).map(item => item.name)

      if (above.length > 0) {
        return { text: 'Layer ' + layer.name + ' has ' + above.join(', ') + ' stacked on it: nothing was removed. Drop ' + (above.length === 1 ? 'that layer' : 'those layers') + ' first.' }
      }

      const out = async (): Promise<void> => {
        await update($, stackAtom, list => list.filter(item => item.name !== layer.name))
        void publish($)
      }
      const tree = await treeOf($, layer)

      // A worktree removed by hand: git forgets it, and so does the stack.
      if (tree === undefined || tree.isGone) {
        await git($, ['worktree', 'prune'])
        await out()

        return { text: 'The worktree of layer ' + layer.name + ' at ' + layer.path + ' was already gone: the layer is out of the stack, and its branch ' + layer.branch + ' is kept.' }
      }

      if (!isForced) {
        // What the tests left there (caches and the like) is no change to keep.
        await excludeJunk($, layer.path)

        const left = await uncommitted($, layer.path)

        if (left === null || left > 0) {
          return {
            text:
              (left === null ? 'git could not read the state of ' + layer.path : 'The worktree of layer ' + layer.name + ' at ' + layer.path + ' has ' + plural(left, 'uncommitted change')) +
              ': nothing was removed. Commit what is to keep there, or /atelier drop ' + layer.name + ' force removes the worktree as it is.',
          }
        }
      }

      if (config.worktree.teardown !== '') {
        const down = await hook($, config.worktree.teardown, layer.path, {
          layer: layer.name,
          branch: layer.branch,
          base: layer.base,
          worktree: layer.path,
          run: layer.runs.at(-1) ?? '',
          root: rootOf(),
        })

        if (down.exitCode !== 0 && !isForced) {
          return { text: 'worktree.teardown failed in ' + layer.path + ', so the worktree was not removed; /atelier drop ' + layer.name + ' force removes it anyway' + failed(down) }
        }
      }

      const removed = await git($, ['worktree', 'remove', ...(isForced ? ['--force'] : []), tree.path], '', config.worktree.timeoutSeconds * 1000)

      if (removed.exitCode !== 0) {
        return { text: 'git worktree remove ' + layer.path + ' failed, and layer ' + layer.name + ' stays in the stack' + failed(removed) }
      }

      await out()

      return { text: 'Layer ' + layer.name + ' is dropped: its worktree at ' + layer.path + ' is removed, and its branch ' + layer.branch + ' is kept.' }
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
    const note = isBriefed ? leadReminder(await read($, runsAtom), await read($, focusAtom), config) : leadBrief(config)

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
    result: await statusOf($, await $.clock.now()),
  }))


  // Starting a run goes through the permission check as any tool that
  // writes does: the person sees the run being launched.
  on('tool.run', { tool: 'mcp__atelier__start' }, ($, e) =>
    oneAtATime(async () => {
      const input = e as unknown as Record<string, unknown>

      if (e.agentId !== undefined) {
        return { deny: 'Only the design lead starts a run.' }
      }

      if (!(await read($, enabledAtom))) {
        return { deny: 'atelier is off in this session: the person turns it on with /atelier on.' }
      }

      // Where in the stack: a new layer on another (on), or an existing one again (layer).
      const asked = { on: text(input.on), layer: text(input.layer) }

      if (asked.on !== '' && asked.layer !== '') {
        return { deny: 'on and layer go apart: on stacks a new layer on another one, layer works in an existing layer again. Give one of them.' }
      }

      // A run reads the project's YAML as it starts.
      await loadConfig($)
      await registerAgents($)

      const going = underWay(await read($, runsAtom))
      const isStacked = await isStackable($)
      // A run in the session's folder goes alone: a second one would share it.
      const alone = isStacked ? going.find(run => run.cwd === '') : going[0]
      const busy = going.find(run => asked.layer !== '' && run.layer === asked.layer)

      if (alone !== undefined) {
        return {
          deny:
            'Run ' + alone.id + ' is still under way, at ' + whereOf(alone) + '. ' +
            (alone.cwd === '' ? 'It works in the session\'s folder, and a second run would share it' : 'A new run would work in the session\'s folder (' + (config.worktree.enabled ? 'it is not in a git repository' : 'worktree.enabled is false') + ')') +
            ': a run there goes alone. Wait for its last message, or have the person stop it with /atelier stop.',
        }
      }

      if (busy !== undefined) {
        return { deny: 'Run ' + busy.id + ' is under way in layer ' + busy.layer + ', at ' + whereOf(busy) + ', and a layer has one run at a time. Wait for its last message, have the person stop it with /atelier stop ' + busy.layer + ', or start this run in a layer of its own.' }
      }

      if (going.length >= config.maxRuns) {
        return {
          deny:
            plural(going.length, 'run') + ' under way, as many as max_runs allows (' + config.maxRuns + '): ' +
            going.map(run => run.id + (run.layer === '' ? '' : ' in layer ' + run.layer) + ', at ' + whereOf(run)).join('; ') +
            '. Wait for the last message of one, or have the person stop one with /atelier stop <run id or layer>.',
        }
      }

      // The stages it goes through, in order. With none, the workflow ends at design.
      const order = runStagesOf(config)
      const first = order[0]

      if (first === undefined) {
        return {
          deny: 'This workflow ends at design: no stage follows it for a run to go through (' + CONFIG_PATH + ': stages, and the teams that are on). The spec settled with the person is its result, and there is nothing to start.',
        }
      }

      const idle = order.find(stage => stage.mode === 'command' && commandsOf(config, stage).length === 0)

      if (idle !== undefined) {
        return {
          deny: 'The ' + idle.name + ' stage runs a command, and none is known: ' + (idle.isBuiltin && idle.name === 'tests' ? 'the project\'s test command goes in test.command' : 'its command goes in its run') + ' in ' + CONFIG_PATH + '. Ask the person which it is and have it written there, then start the run.',
        }
      }

      const specPath = text(input.spec_path)
      let spec = ''

      try {
        spec = await $.fs.read(inSession(specPath))
      } catch {
        return { deny: 'Cannot read the spec at "' + specPath + '". Write it first, then start the run.' }
      }

      const takers = taskTeamsOf(config)
      const listed = input.tasks
      // A run where no stage hands out tasks takes the spec alone.
      const parsed: TaskInput =
        takers.length > 0
          ? tasksOf(listed)
          : listed === undefined || listed === null || (Array.isArray(listed) && listed.length === 0)
            ? { tasks: [] }
            : { problem: 'No stage of this workflow hands out tasks (its stages: ' + order.map(stage => stage.name).join(', ') + '): start the run with the spec alone, without tasks.' }

      if ('problem' in parsed) {
        return { deny: parsed.problem }
      }

      // A min at the lead's stage is how many of the team's agents a spec must have been through.
      const design = await read($, designAtom)
      const owed = leadTeamsOf(config).find(team => design.filter(agent => agent.team === team.name && agent.status === 'done').length < team.min)

      if (owed !== undefined) {
        return { deny: 'This project wants at least ' + plural(owed.min, 'agent') + ' of the ' + owed.name + ' team to have read a spec before a run starts (atelier:' + agentName(owed) + '). Dispatch them on ' + specPath + ', settle what they find with the person, then start the run.' }
      }

      const at = await $.clock.now()
      const slug = (specPath.split('/').at(-1) ?? 'run').replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40)
      const stem = (slug === '' ? 'run' : slug) + '-' + Math.round(at).toString(36)
      // Two runs of one spec started in the same instant each have an id of their own.
      const taken = new Set((await read($, runsAtom)).map(run => run.id))
      const id = [stem, ...Array.from({ length: taken.size }, (_, index) => stem + '-' + (index + 2))].find(name => !taken.has(name)) ?? stem
      // Its layer, made now where it is a new one: the last step before the run, once nothing else refuses it.
      const where = await placeRun($, asked, id, specPath, at, isStacked)

      if (typeof where === 'string') {
        return { deny: where }
      }

      const layer = where.layer
      const made: Run = {
        id,
        specPath,
        startedAt: at,
        phase: 'running',
        stage: first.name,
        // The pipeline as it starts: the board shows it, and the run goes through it.
        stages: config.stages,
        passes: [],
        returns: {},
        granted: {},
        returning: [],
        tasks: parsed.tasks,
        workers: [],
        questions: [],
        log: [{ at, text: parsed.tasks.length > 0 ? 'run started with ' + plural(parsed.tasks.length, 'task') : 'run started on the spec alone' }],
        tests: null,
        base: null,
        layer: layer?.name ?? '',
        cwd: where.folder,
        branch: layer?.branch ?? '',
      }

      // What the run's folder holds now: the board shows what the run changes from here.
      await ignore($).catch(() => undefined)
      made.base = await snapshot($, made, '')
      changesOf.delete(made.id)

      if (layer !== null) {
        await update($, stackAtom, list => (where.isNew ? [...list, layer] : list.map(item => (item.name === layer.name ? layer : item))))
      }

      // It starts at its first stage, whatever its mode; the session's timer launches it.
      await update($, runsAtom, runs => keptOf([...runs, entered(made, first.name, at)]))
      await update($, designAtom, () => [])
      void publish($)

      const commands = order.filter(stage => stage.mode === 'command').flatMap(stage => commandsOf(config, stage).map(command => stage.name + ': ' + command))

      return {
        result: [
          'Run ' + made.id + ' started ' + (made.tasks.length > 0 ? 'on ' + plural(made.tasks.length, 'task') : 'on the spec alone') + '. It goes through ' + order.map(stage => stage.name).join(', ') + ', starting with ' + first.name + '.',
          layer === null
            ? ''
            : where.isNew
              ? 'It works in a new layer of the stack, ' + layer.name + ': a git worktree at ' + layer.path + ', on the branch ' + layer.branch + ', stacked on ' + belowOf(layer) + '. You stay in this folder.'
              : 'It works in layer ' + layer.name + ' again: its worktree at ' + layer.path + ', on the branch ' + layer.branch + '.',
          where.folder === '' || where.folder === layer?.path ? '' : 'Its folder there is ' + where.folder + ', as this one is of the repository.',
          ...where.notes,
          commands.length === 0 ? '' : 'Commands: ' + commands.join(' ; '),
          configProblems.length === 0 ? '' : 'Problems in ' + CONFIG_PATH + ': ' + configProblems.join('; '),
          'It runs in the background. Tell the person it has started and that /atelier board opens the board, then end your turn: its questions and its last message reach you as messages, each starting a turn of yours. Do not wait on the run or ask its status in a loop.',
        ]
          .filter(line => line !== '')
          .join('\n'),
      }
    }),
  )

  on('tool.call', { tool: 'mcp__atelier__answer' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const id = text(input.question_id)
    const answer = text(input.answer)
    const runs = await read($, runsAtom)
    // Its run is the one that asked it: an id is the session's alone.
    const run = runs.find(item => item.questions.some(question => question.id === id))
    const question = run?.questions.find(item => item.id === id)

    if (e.agentId !== undefined) {
      return { deny: 'Only the design lead answers a question.' }
    }

    if (run === undefined || question === undefined || answer === '') {
      const open = runs.flatMap(item => item.questions.filter(other => other.answer === null).map(other => other.id + ' (run ' + item.id + ')'))

      return { deny: 'No question has the id "' + id + '", or the answer is empty. Open: ' + (open.join(', ') || 'none') + '.' }
    }

    if (question.answer !== null) {
      return { deny: id + ' is already answered: ' + question.answer }
    }

    // A question an earlier version stored is an orchestrator's.
    const about = question.about ?? 'escalate'
    const choice = choiceOf(answer)

    if (about === 'then' && choice !== 'retry' && choice !== 'continue' && choice !== 'stop') {
      return { deny: 'Start the answer to ' + id + ' with retry, continue or stop; what follows the word goes to the teams with a retry.' }
    }

    const pass = run.passes.find(item => item.id === question.pass)
    // What follows the word of a retry goes with what the stage sends back.
    const note = about === 'then' ? answer.replace(/^\s*\S+[\s,.:;-]*/, '').trim() : answer

    await mutate($, run.id, (held, at) => {
      const answered = logged({ ...held, questions: held.questions.map(item => (item.id === id ? { ...item, answer } : item)) }, at, id + ' answered' + (about === 'then' ? ': ' + choice : ''))
      const asking = held.passes.find(item => item.id === question.pass)

      if (about === 'escalate' || asking === undefined || asking.state !== 'asking' || held.phase !== 'running') {
        return answered
      }

      // The engine's own question: the pass is judged again, with the answer.
      return withPass(
        { ...answered, granted: choice === 'retry' ? { ...held.granted, [asking.stage]: (held.granted[asking.stage] ?? 0) + 1 } : held.granted },
        asking.id,
        item => ({ ...item, state: 'closed', answer: about === 'decisions' ? answer : note === '' ? item.answer : [item.answer, note].filter(part => part !== '').join('\n\n') }),
      )
    })

    if (about !== 'escalate') {
      return {
        result:
          run.phase !== 'running' || pass?.state !== 'asking'
            ? 'Recorded, but the run no longer waits on ' + id + '.'
            : about === 'decisions'
              ? 'Recorded: the run goes on with the person\'s decisions.'
              : choice === 'retry'
                ? 'Recorded: ' + pass.stage + ' sends the run back once more.'
                : choice === 'continue'
                  ? 'Recorded: the run goes on past ' + pass.stage + '.'
                  : 'Recorded: the run stops, and its last message follows.',
      }
    }

    const waiter = answerWaiters.get(id)

    if (waiter === undefined) {
      return { result: 'Recorded, but the orchestrator no longer waits on ' + id + ' (the run ended, or the mod was reloaded).' }
    }

    answerWaiters.delete(id)
    waiter.resolve(answer)

    return { result: 'Sent to the orchestrator, which goes on.' }
  })

  on('tool.call', { tool: 'mcp__atelier__dispatch' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const seat = await seatOf($, e.agentId)

    if (typeof seat === 'string') {
      return { deny: seat }
    }

    const { run, pass, stage } = seat
    const teams = teamsAt(config, stage.name)
    const writing = teams.filter(writes)
    const named = text(input.team) || 'all'
    // all: the teams that write, each on its tasks; every team where none writes.
    const chosen = named === 'all' ? (writing.length > 0 ? writing : teams) : teams.filter(team => team.name === named)
    const ids = texts(input.task_ids)
    const unknown = ids.filter(id => !run.tasks.some(task => task.id === id))
    const notes = Object.entries(typeof input.notes === 'object' && input.notes !== null ? input.notes : {})

    if (unknown.length > 0 || chosen.length === 0) {
      return { deny: 'Unknown task or team. Tasks: ' + (run.tasks.map(task => task.id).join(', ') || 'none') + '; teams of your stage: all, ' + teams.map(team => team.name).join(', ') + '.' }
    }

    const strangers = notes.filter(([team]) => !teams.some(item => item.name === team)).map(([team]) => team)

    if (strangers.length > 0) {
      return { deny: 'notes go by team of your stage: ' + strangers.join(', ') + ' is none of ' + teams.map(team => team.name).join(', ') + '.' }
    }

    const noteOf = (team: Team): string => text(notes.find(([name]) => name === team.name)?.[1])
    const tasks = ids.length === 0 ? run.tasks : run.tasks.filter(task => ids.includes(task.id))
    const asked = typeof input.agents === 'number' ? Math.round(input.agents) : undefined
    const spec = await readSpec($, run)
    const plans: { team: Team; label: string; taskIds: string[]; prompt: string }[] = []
    const joined: Worker[] = []
    const full: string[] = []

    for (const team of chosen) {
      const atWork = run.workers.filter(worker => worker.team === team.name && worker.status === 'running')
      const count = Math.min(team.max - atWork.length, Math.max(team.min, Math.min(team.max, asked ?? team.max)))
      const taken = run.workers.filter(worker => worker.team === team.name).length

      if (!writes(team)) {
        // A team that reads is given the stage's input and the note; a call
        // that comes again while its agents read waits on them.
        if (atWork.length > 0) {
          joined.push(...atWork)
        } else if (count < 1) {
          full.push(team.name)
        } else {
          const input = inputOf(run, pass)
          const angles: (Angle | null)[] = team.angles.length > 0 ? team.angles.slice(0, count) : Array.from({ length: count }, () => null)

          plans.push(
            ...angles.map((angle, index) => ({
              team,
              label: (angle === null ? team.name + '-' + (taken + index + 1) : team.name + ':' + angle.name) + (angle === null ? '' : roundOf(run, pass)),
              taskIds: [],
              prompt: stageBrief(run, spec, stage, angle, input, noteOf(team)),
            })),
          )
        }

        continue
      }

      // A team named alone takes every task listed; under all, those it takes part in.
      const mine = named === 'all' ? tasks.filter(task => team.name in task.sides) : tasks
      // A call that comes again while its agents work starts no second agent
      // on a task: it waits on the one at work, within the team's max.
      const free = mine.filter(task => !atWork.some(worker => worker.taskIds.includes(task.id)))

      joined.push(...atWork.filter(worker => worker.taskIds.some(id => mine.some(task => task.id === id))))

      if (free.length > 0 && count < 1) {
        full.push(team.name)
      } else if (free.length > 0) {
        plans.push(
          ...shareOut(free, count).map((group, index) => {
            const label = team.name + '-' + (taken + index + 1)

            return {
              team,
              label,
              taskIds: group.map(task => task.id),
              prompt: workerBrief(run, spec, team, label, group) + (noteOf(team) === '' ? '' : '\n\n---\n\nFrom the orchestrator, before you start:\n\n' + noteOf(team)),
            }
          }),
        )
      }
    }

    if (plans.length === 0 && joined.length === 0) {
      return {
        deny: full.length === 0 ? 'No team takes part in these tasks.' : 'The ' + full.join(', ') + ' team has its most agents at work: dispatch it again once one has reported.',
      }
    }

    const reports = await Promise.all([
      ...plans.map(plan => runAgent($, seat, plan.team, plan.label, plan.taskIds, plan.prompt)),
      ...joined.map(async (worker): Promise<string> => {
        const waiting = awaited.get(worker.id)

        return waiting === undefined
          ? worker.label + (worker.taskIds.length === 0 ? '' : ' (' + worker.taskIds.join(', ') + ')') + ': at work since an earlier call that no longer waits on it. No second agent was started: mcp__atelier__status shows when it has reported.'
          : reportBlock(worker.label, worker.taskIds, await held($, waiting)) + '\n(' + worker.label + ' was already at work when this call came: no second agent was started.)'
      }),
    ])

    return { result: reports.join('\n\n') }
  })

  on('tool.call', { tool: 'mcp__atelier__feedback' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const seat = await seatOf($, e.agentId)

    if (typeof seat === 'string') {
      return { deny: seat }
    }

    const { run, pass, stage } = seat
    const teams = teamsAt(config, stage.name)
    const items = (Array.isArray(input.items) ? input.items : []).map(item => {
      const fields = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>

      return {
        team: teams.find(team => team.name === text(fields.team)),
        ids: texts(fields.task_ids).filter(id => run.tasks.some(task => task.id === id)),
        message: text(fields.message),
      }
    })

    if (items.length === 0 || items.some(item => item.team === undefined || item.message === '' || (writes(item.team) && item.ids.length === 0))) {
      return { deny: 'Each item needs a team of your stage (' + teams.map(team => team.name).join(', ') + '), a message, and for a team that writes, task ids of this run.' }
    }

    // The latest agents of a team that reads: those it was last dispatched with.
    const readersOf = (team: Team): Worker[] => {
      const mine = run.workers.filter(worker => worker.team === team.name && worker.id !== '')
      const last = Math.max(0, ...mine.map(worker => worker.pass))

      return mine.filter(worker => worker.pass === last)
    }
    const unread = items.filter(item => item.team !== undefined && !writes(item.team) && readersOf(item.team).length === 0).map(item => item.team?.name ?? '')

    if (unread.length > 0) {
      return { deny: unread.join(', ') + ' has no agent to wake: dispatch it first.' }
    }

    // A count of the rounds each task took, for the board; nothing caps it.
    const named = [...new Set(items.flatMap(item => (item.team !== undefined && writes(item.team) ? item.ids : [])))]

    await mutate($, run.id, current => withTasks(current, named, task => ({ ...task, rounds: task.rounds + 1 })))

    const spec = await readSpec($, run)
    let made = 0

    /** A fix asked of an agent: the tasks it is on, none for a team that reads, and what the orchestrator says of them. */
    type Ask = { ids: readonly string[]; message: string }

    /**
     * Wakes one agent with all this call asks of it, or starts a new one in
     * its place when it cannot be woken. An agent at work for an earlier call,
     * its feedback or its dispatch, is sent the message and waited on through
     * that call's wait: the agent reports once, and a second wait of its own
     * would take that report from the first, which would then wait for good.
     */
    const woken = async (team: Team, worker: Worker, asks: readonly Ask[], fresh: (ids: readonly string[], message: string) => Promise<string>): Promise<string> => {
      const ids = [...new Set(asks.flatMap(ask => ask.ids))]
      // Several messages go as one, each under its tasks.
      const message = asks.map(ask => (asks.length === 1 || ask.ids.length === 0 ? '' : 'On ' + ask.ids.join(', ') + ':\n\n') + ask.message).join('\n\n---\n\n')
      const said = 'From the orchestrator' + (asks.length > 1 || ids.length === 0 ? '' : ', on ' + ids.join(', ')) + ':\n\n' + message + '\n\nFix it, then report again as before.'
      const before = awaited.get(worker.id)

      if (before !== undefined) {
        const isDelivered = await wake(run.id, worker.id, said)
        const given = isDelivered ? await tell($, run.id, worker.label, [['Message', said]]) : undefined

        await mutate($, run.id, (current, at) =>
          logged(
            isDelivered ? withSide(current, team.name, ids, 'working') : current,
            at,
            'feedback to ' + worker.label + (ids.length === 0 ? '' : ' on ' + ids.join(', ')) + (isDelivered ? ', at work' : ' not sent: it was at work and could not be reached'),
            given,
          ),
        )

        const report = await held($, before)

        if (isDelivered) {
          await mutate($, run.id, current => withSide(current, team.name, ids, sideAfter(report)))
        }

        return (
          reportBlock(worker.label, ids, report) +
          '\n(' +
          worker.label +
          (isDelivered
            ? ' was already at work when this call came: the message reached it there, and this is the report it ended that work with. Send it again if the report does not answer it.)'
            : ' was already at work when this call came, and the message did not reach it: send it again once it has reported.)')
        )
      }

      const waiting = waitReport($, run.id, worker.id)

      if (!(await wake(run.id, worker.id, said))) {
        // A call that came meanwhile waits on this wait: it ends, as this agent will not report.
        const waiter = reportWaiters.get(worker.id)

        reportWaiters.delete(worker.id)
        awaited.delete(worker.id)
        waiter?.resolve({ status: 'failed', text: 'could not be woken: a new agent was started in its place' })

        return fresh(ids, message)
      }

      const given = await tell($, run.id, worker.label, [['Message', said]])

      await mutate($, run.id, (current, at) =>
        logged(
          {
            ...withSide(current, team.name, ids, 'working'),
            workers: current.workers.map(item => (item.id === worker.id ? { ...item, status: 'running', endedAt: null, runs: item.runs + 1, pass: pass.id } : item)),
          },
          at,
          'feedback to ' + worker.label + (ids.length === 0 ? '' : ' on ' + ids.join(', ')),
          given,
        ),
      )

      const report = await held($, waiting)

      await mutate($, run.id, current => withSide(current, team.name, ids, sideAfter(report)))

      return reportBlock(worker.label, ids, report)
    }

    // What each agent is asked, put together across the items: one named by
    // several is woken once and reports once. The tasks no agent held yet go
    // to a new one, item by item.
    const asked = new Map<string, { team: Team; worker: Worker; asks: Ask[] }>()
    const unheld: { team: Team; ids: string[]; message: string }[] = []

    for (const item of items) {
      const team = item.team

      if (team === undefined) {
        continue
      }

      if (!writes(team)) {
        for (const worker of readersOf(team)) {
          asked.set(worker.id, { team, worker, asks: [...(asked.get(worker.id)?.asks ?? []), { ids: [], message: item.message }] })
        }

        continue
      }

      // The agent that last held each task, and the tasks it is woken for.
      const holders = new Map<string, string[]>()
      const orphans: string[] = []

      for (const id of item.ids) {
        const holder = run.workers.findLast(worker => worker.team === team.name && worker.id !== '' && worker.taskIds.includes(id))

        if (holder === undefined) {
          orphans.push(id)
        } else {
          holders.set(holder.id, [...(holders.get(holder.id) ?? []), id])
        }
      }

      for (const [agentId, ids] of holders) {
        const worker = run.workers.find(other => other.id === agentId) as Worker

        asked.set(agentId, { team, worker, asks: [...(asked.get(agentId)?.asks ?? []), { ids, message: item.message }] })
      }

      if (orphans.length > 0) {
        unheld.push({ team, ids: orphans, message: item.message })
      }
    }

    /** A new agent of a team in the place of one that cannot be woken, or for tasks none held. */
    const fresh = async (team: Team, ids: readonly string[], message: string): Promise<string> => {
      made += 1

      const label = team.name + '-' + (run.workers.filter(worker => worker.team === team.name).length + made)

      if (!writes(team)) {
        return runAgent($, seat, team, label, [], stageBrief(run, spec, stage, null, inputOf(run, pass), message))
      }

      const tasks = run.tasks.filter(task => ids.includes(task.id))

      return runAgent(
        $,
        seat,
        team,
        label,
        ids,
        workerBrief(run, spec, team, label, tasks) + '\n\n---\n\nAnother agent already worked on these tasks; its files are in place. The orchestrator asks for this fix:\n\n' + message,
      )
    }

    const reports = await Promise.all([
      ...[...asked.values()].map(({ team, worker, asks }) => woken(team, worker, asks, (ids, message) => fresh(team, ids, message))),
      ...unheld.map(item => fresh(item.team, item.ids, item.message)),
    ])

    return { result: reports.join('\n\n') }
  })

  on('tool.call', { tool: 'mcp__atelier__mark' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const seat = await seatOf($, e.agentId)

    if (typeof seat === 'string') {
      return { deny: seat }
    }

    const { run } = seat
    const id = text(input.task_id)
    const verdict = text(input.verdict)

    if (!run.tasks.some(task => task.id === id) || (verdict !== 'green' && verdict !== 'red' && verdict !== 'blocked')) {
      return { deny: 'mark needs a task of this run (' + (run.tasks.map(task => task.id).join(', ') || 'none') + ') and a verdict: green, red or blocked.' }
    }

    await mutate($, run.id, (current, at) =>
      logged(withTasks(current, [id], task => ({ ...task, verdict, note: text(input.note) })), at, id + ' marked ' + verdict),
    )

    return { result: id + ' is ' + verdict + ' on the board.' }
  })

  on('tool.call', { tool: 'mcp__atelier__escalate' }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const seat = await seatOf($, e.agentId)

    if (typeof seat === 'string') {
      return { deny: seat }
    }

    const { run, pass, stage } = seat
    const question = text(input.question)

    if (question === '') {
      return { deny: 'escalate needs a question.' }
    }

    const id = await addQuestion($, run.id, { text: question, about: 'escalate', pass: pass.id })
    const answered = new Promise<string>(resolve => answerWaiters.set(id, { run: run.id, resolve }))
    const asked = 'The ' + stage.name + ' orchestrator of run ' + run.id + (run.layer === '' ? '' : ', in layer ' + run.layer + ',') + ' has a question (' + id + ') and waits on the answer:\n\n' + question + '\n\nAnswer it yourself only if the spec or the person already settled it; otherwise ask the person. Then call mcp__atelier__answer with question_id "' + id + '".'
    const given = await tell($, run.id, id, [['Message to the design lead', asked]])

    await mutate($, run.id, (current, at) => logged(current, at, id + ' asked: ' + question.slice(0, 120), given))

    // A turn of the lead's own, once the session is idle; the orchestrator
    // waits on the answer meanwhile.
    outbox.push(asked)

    return { result: 'Answer to ' + id + ': ' + (await held($, answered)) }
  })

  on('agent.report', async ($, e, next) => {
    // The report is of the run whose workers hold the agent's id.
    const run = runWith(await read($, runsAtom), e.agentId)
    const worker = run?.workers.find(item => item.id === e.agentId)
    const status = e.status === 'completed' ? 'done' : e.status === 'failed' ? 'failed' : 'stopped'

    if (run === undefined || worker === undefined) {
      const design = await read($, designAtom)

      if (design.some(agent => agent.id === e.agentId)) {
        const at = await $.clock.now()

        await update($, designAtom, list => list.map(agent => (agent.id === e.agentId ? { ...agent, status, endedAt: at } : agent)))
        void publish($)
      }

      return next(e)
    }

    const said = e.text.trim() === '' ? undefined : await tell($, run.id, worker.label + '-report', [['Report of ' + worker.label, e.text]])
    const isOrchestrator = worker.team === 'orchestrator'
    const mode = run.stages.find(stage => stage.name === worker.stage)?.mode

    await mutate($, run.id, (current, at) => {
      const reported = logged(
        {
          ...current,
          workers: current.workers.map(item =>
            item.id === e.agentId
              ? // At a stage with no orchestrator the report is the agent's part of the stage's; a late one takes the place of the silence.
                { ...item, status, endedAt: at, report: mode === 'parallel' ? cutEnd(e.text.trim(), REPORT_LIMIT) : item.report }
              : item,
          ),
        },
        at,
        worker.label + ' ' + (e.status === 'completed' ? 'reported' : e.status),
        said,
      )
      const pass = current.passes.at(-1)
      const stage = current.stages.find(item => item.name === worker.stage)

      // An orchestrator's report is its stage's, and closes it.
      if (!isOrchestrator || current.phase !== 'running' || pass === undefined || stage === undefined || pass.id !== worker.pass || pass.state !== 'working') {
        return reported
      }

      if (e.status !== 'completed' || e.text.trim() === '') {
        return withPass(reported, pass.id, item => ({ ...item, state: 'closed', verdict: 'stop', endedAt: at, outcome: 'ended without a report from its orchestrator' + (e.status === 'completed' ? '' : ' (' + e.status + ')') }))
      }

      const parts = partsOf(stage, e.text)
      const verdict = stage.sendsBack !== null && parts.fix !== '' ? 'fail' : 'pass'

      return withPass(reported, pass.id, item => ({
        ...item,
        state: 'closed',
        verdict,
        endedAt: at,
        report: cutEnd(parts.report, REPORT_LIMIT),
        fix: cutEnd(parts.fix, REPORT_LIMIT),
        decide: cutEnd(parts.decide, REPORT_LIMIT),
        outcome: verdict === 'fail' ? 'found what is to fix' : 'passed',
      }))
    })

    // An agent that ends has usually left files behind it.
    void refreshChanges($, run.id).catch(() => undefined)

    if (isOrchestrator) {
      return { consumed: 'atelier takes this report as the ' + worker.stage + ' stage\'s: the stages after it are given it, and the run\'s last message carries it to the design lead' }
    }

    const waiter = reportWaiters.get(e.agentId)

    if (waiter !== undefined) {
      reportWaiters.delete(e.agentId)
      waiter.resolve({ status: e.status, text: e.text })
    }

    return {
      consumed:
        mode === 'parallel'
          ? 'atelier gathers the reports of the ' + worker.stage + ' stage, and the run\'s last message carries them to the design lead'
          : 'atelier hands this report to the orchestrator of its stage',
    }
  }).catch(($, e, next) => next(e))

  // An agent of a team of the lead's stage the lead dispatched: held to its
  // team's max at once, and shown on the board while it works.
  on('agent.spawn', { subagentType: /^atelier:/ }, async ($, e, next) => {
    const team = leadTeamsOf(config).find(item => 'atelier:' + agentName(item) === e.subagentType)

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
      const agent = workerOf({ id: agentId, team: team.name, stage: team.stage, label: e.description || agentName(team), pass: 0 }, at)

      await update($, designAtom, list => [...list, agent].slice(-20))
      void publish($)
    }

    return started
  })

  // The teams are kept apart by what they can say, not by what they can read:
  // every file is open to all. Each writes its own files alone, and none
  // writes the run's records. An agent of a run in a worktree, whatever its
  // team, writes in that worktree alone, where its paths are judged. A shell
  // command is not judged here.
  on('tool.call', { tool: /^(Edit|Write|NotebookEdit)$/ }, async ($, e, next) => {
    if (e.agentId === undefined) {
      return next(e)
    }

    // Judged in the folder of the caller's run.
    const run = runWith(await read($, runsAtom), e.agentId)
    const worker = run?.workers.find(item => item.id === e.agentId)
    const input = e as unknown as Record<string, unknown>
    const named = text(input.file_path) || text(input.notebook_path)

    if (run === undefined || worker === undefined || named === '') {
      return next(e)
    }

    const path = await pathIn($, run.cwd === '' ? inSession('') : run.cwd, named)

    if (path === null) {
      return run.cwd === ''
        ? next(e)
        : { deny: 'atelier: ' + named + ' is outside ' + run.cwd + ', the worktree this run works in. Write there alone: every path of your tasks is relative to that folder.' }
    }

    if (path === RUNS || path.startsWith(RUNS + '/')) {
      return { deny: 'atelier: the run\'s records are not yours to write.' }
    }

    // The team that writes it works for: the path guard holds it to its files.
    const team = worker.team === 'orchestrator' ? undefined : config.teams.find(item => item.name === worker.team)

    if (team === undefined || !writes(team)) {
      return next(e)
    }

    const owner = ownerOf(path, zonesOf(run))

    return owner !== null && owner !== team.name
      ? { deny: 'atelier: ' + path + ' belongs to the ' + owner + ', and you write your own team\'s files alone. Say in your report what you think is wrong there.' }
      : next(e)
  }).catch(($, e, next) =>
    next.called || e.agentId === undefined ? next(e) : { deny: 'atelier: the path guard failed, so the call is refused.' },
  )

  // A worktree outside the project's folder is no part of the session's
  // workspace: each file call there asks, and a background agent has nobody
  // to answer. atelier answers the file asks of an agent of a run under way
  // inside that run's worktree: a read, and a write where the agent's team
  // writes and its permission mode accepts edits without asking. Each ask is
  // answered, the folder given to the session each time. The write guard
  // above still judges the write; anything else is the session's rules' to
  // answer, a shell command included.
  on('classic.PermissionRequest', async ($, e, next) => {
    const asked = FILE_ASKS[e.tool_name]
    const run = asked === undefined ? undefined : runWith(await read($, runsAtom), e.agent_id)
    const worker = run?.workers.find(item => item.id === e.agent_id)

    if (asked === undefined || run === undefined || worker === undefined || run.phase !== 'running' || run.cwd === '') {
      return next(e)
    }

    // The layer's worktree; the run's folder in it where the stack no longer has the layer.
    const tree = (await read($, stackAtom)).find(item => item.name === run.layer)?.path ?? run.cwd
    const input = (typeof e.tool_input === 'object' && e.tool_input !== null ? e.tool_input : {}) as Record<string, unknown>
    const from = e.cwd === '' ? run.cwd : e.cwd
    const named = text(input[asked.key]) || (asked.isOptional ? from : '')
    const pattern = e.tool_name === 'Glob' ? text(input.pattern) : ''

    // A pattern of Glob's may reach out of the folder it searches.
    if (named === '' || pattern.startsWith('/') || pattern.split('/').includes('..')) {
      return next(e)
    }

    const path = await pathIn($, tree, named.startsWith('/') ? named : from.replace(/\/+$/, '') + '/' + named)
    const team = config.teams.find(item => item.name === worker.team)
    // The team's mode ("": the session's), and the one in force for this call: both accept edits.
    const modes = team === undefined ? [] : [team.permissionMode === '' ? (e.permission_mode ?? '') : team.permissionMode, e.permission_mode ?? team.permissionMode]

    if (path === null || (asked.isWrite && (team === undefined || !writes(team) || !modes.every(mode => ACCEPTS_EDITS.includes(mode))))) {
      return next(e)
    }

    return { decision: { behavior: 'allow' as const, updatedPermissions: [{ type: 'addDirectories' as const, directories: [tree], destination: 'session' as const }] } }
  }).catch(($, e, next) => next(e))

  // Nor does any agent of a run message anyone.
  on('session.send', async ($, e, next) => {
    if (e.agentId === undefined) {
      return next(e)
    }

    const team = runWith(await read($, runsAtom), e.agentId)?.workers.find(worker => worker.id === e.agentId)?.team

    // Every agent of a run but the orchestrators: the teams of every stage alike.
    return team !== undefined && team !== 'orchestrator'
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

    const runs = await read($, runsAtom)
    const focus = await read($, focusAtom)
    const design = await read($, designAtom)
    const { Box, Text } = $.ui.resolve(e)
    const going = underWay(runs)
    // The runs under way, a row of steps each; with none, the last that ended, or the pipeline alone.
    const shown: (Run | null)[] = going.length > 0 ? going.slice(0, BAND_ROWS) : [runs.at(-1) ?? null]
    const isLabelled = going.length > 1
    // The one run shown, when one is: the first row names its branch.
    const single = isLabelled ? null : shown[0] ?? null
    const reading = design.filter(agent => agent.status === 'running').length

    /** One run's row: its steps, its return under way, its tasks and agents, its questions; led by its layer where several are under way. */
    const row = (run: Run | null, index: number) => {
      const steps = stepsOf(run, config.stages)
      const now = stepOf(run, steps)
      const isStopped = run?.phase === 'stopped'
      const isOver = run?.phase === 'done'
      const back = returnOf(run)
      const tasks = run?.tasks ?? []
      const green = tasks.filter(task => task.verdict === 'green').length
      const failing = tasks.filter(task => columnOf(task) === 'failing').length
      const blocked = tasks.filter(task => task.verdict === 'blocked').length
      const running = run?.workers.filter(worker => worker.status === 'running' && worker.team !== 'orchestrator').length ?? 0
      const waiting = run?.questions.filter(question => question.answer === null).length ?? 0
      const filled = tasks.length === 0 ? 0 : Math.round((10 * green) / tasks.length)

      return (
        <Text key={run?.id ?? 'none'} wrap="truncate-end">
          {isLabelled && run !== null && <Text bold>{(run.layer === '' ? run.id : run.layer) + '  '}</Text>}
          {steps.map((step, at) => (
            <Text key={step}>
              {at > 0 && <Text dimColor>{' ─ '}</Text>}
              {at < now || isOver ? (
                <Text color="success">{'✓ ' + step}</Text>
              ) : at > now ? (
                <Text dimColor>{'○ ' + step}</Text>
              ) : isStopped ? (
                <Text color="error" bold>{'■ ' + step + ' (stopped)'}</Text>
              ) : (
                <Text color="claude" bold>{'● ' + step}</Text>
              )}
            </Text>
          ))}
          {/* A return under way: the stage that sent the run back, and how many times. */}
          {back !== undefined && <Text color="warning">{'   ↺ ' + returnLine(back)}</Text>}
          {run !== null && tasks.length > 0 && (
            <Text>
              <Text dimColor>{'   '}</Text>
              <Text color="success">{'▰'.repeat(filled)}</Text>
              <Text dimColor>{'▱'.repeat(10 - filled) + ' ' + green + '/' + tasks.length + ' green'}</Text>
              {failing > 0 && <Text color="error">{' · ' + failing + ' failing'}</Text>}
              {blocked > 0 && <Text color="warning">{' · ' + blocked + ' blocked'}</Text>}
              {running > 0 && <Text dimColor>{' · ' + plural(running, 'agent') + ' at work'}</Text>}
            </Text>
          )}
          {/* A run with no task has none to count, only its agents. */}
          {run !== null && tasks.length === 0 && running > 0 && <Text dimColor>{'   ' + plural(running, 'agent') + ' at work'}</Text>}
          {/* The design agents are the lead's, on the first row alone. */}
          {index === 0 && reading > 0 && <Text dimColor>{' · ' + plural(reading, 'agent') + ' on the design'}</Text>}
          {waiting > 0 && <Text color="warning" bold>{' · ' + plural(waiting, 'question') + ' for you'}</Text>}
        </Text>
      )
    }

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
          {/* The branch of the one run shown: its name says the layer's. Several each lead their row with their layer. */}
          {single !== null && single.branch !== '' && <Text dimColor>{' · ⎇ ' + single.branch}</Text>}
        </Text>
        {shown.map(row)}
        {going.length > BAND_ROWS && <Text dimColor>{'+' + (going.length - BAND_ROWS) + ' more'}</Text>}
      </Box>
    )
  })
}
