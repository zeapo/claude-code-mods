import type { SendsBack, Solo, Stage, StageDef } from '../types'
import type { Toolchain } from './detect'
import { load } from './vendor/js-yaml.mjs'

/** One angle an agent of a team reads from. */
export type Angle = { name: string; focus: string }

// Kept in the types, where a stage's orchestrator is one; the engine reads it from here.
export type { Solo }

export type Team = Solo & {
  /** Its key under teams in the YAML. */
  name: string
  /** The name of the stage it works at: any stage that is not a command. */
  stage: Stage
  /** One of the four the mod ships; any other is the project's own. */
  isBuiltin: boolean
  /** The built-in team whose instructions it works under: its own name for one of the four, the one a team of the project's extends, or none. */
  base: string
  /** One line: what the team is for, as the lead and the orchestrators read it. */
  description: string
  /** The fewest and the most agents of the team at work at once; a max of 0 turns the team off. */
  min: number
  max: number
  /** The paths the team owns, which no other team writes. A team with paths writes; one with none reads. */
  paths: string[]
  /** A command of the team's own that runs its tests, beside the project's, at the tests stage; see Config.test. */
  test: { command: string }
  /** One agent per angle; none, and each agent reads with the team's instructions alone. */
  angles: Angle[]
  /** The only tools its agents may call; empty: every tool but the withheld ones. */
  tools: string[]
  /** Tools withheld from its agents, beside the ones its stage withholds. */
  disallowedTools: string[]
  /** Its agents get the CLAUDE.md block (the person's, the project's, the rules); false leaves it out. */
  claudeMd: boolean
}

/**
 * Where a run works inside a git repository: a worktree of its own, on a
 * branch of its own, one layer of the session's stack. The commands are the
 * person's hooks, run through sh -c with the ATELIER_* variables.
 */
export type Worktree = {
  /** false: a run works in the session's folder. */
  enabled: boolean
  /** Where atelier makes the worktrees when create is empty, from the project's root. */
  dir: string
  /** A layer's branch; {name} is the layer's name. */
  branch: string
  /** A command that makes the worktree in atelier's place, from the project's root; empty: git worktree add. */
  create: string
  /** A command run in a new worktree before the first stage. */
  setup: string
  /** A command run in a worktree before /atelier drop removes it. */
  teardown: string
  /** How long each of those commands, and git worktree add, may take. */
  timeoutSeconds: number
  /** Gitignore patterns git ignores in the layers, beside JUNK: kept out of their commits. */
  ignore: string[]
}

export type Config = {
  /** The rounds of the built-in tests stage when its entry sets none: how many times it may send back to build. */
  maxRounds: number
  /** How long a stage waits for one agent's report. */
  agentTimeoutMinutes: number
  /** How many runs may be under way at once in a session, each in a layer of its own. */
  maxRuns: number
  boardRefreshSeconds: number
  test: {
    /** Run by the tests stage through sh -c from the project's root; empty: none is known. */
    command: string
    timeoutSeconds: number
  }
  /** Added to the design lead's brief. */
  leadPrompt: string
  /** The lead opens an artifact for each design, to work on it with the person. */
  leadArtifact: boolean
  /** The defaults of every stage's orchestrator; a stage's own settings go over them. */
  orchestrator: Solo
  /** The pipeline a run goes through, in order. */
  stages: StageDef[]
  /**
   * The four built-in teams, then the project's own in the file's order. A
   * built-in team whose stage is not in stages is kept, and not in force.
   */
  teams: Team[]
  worktree: Worktree
}

// Every agent runs at medium effort: it works from a spec or a contract that
// is already exact, and a run waits on its slowest agent. All run on opus but
// the reviewers, below, who are the last to read the result.
const SOLO: Solo = { model: 'opus', effort: 'medium', prompt: '', permissionMode: '', skills: [] }

const TEAM = { ...SOLO, isBuiltin: true, paths: [], test: { command: '' }, angles: [], tools: [], disallowedTools: [], claudeMd: true }

// A team that writes files, and an agent in the background may have nobody to
// ask: its edits are accepted unless the project says otherwise. The person
// has allowed the run itself, and the path guards hold each team to its files.
const WRITING_MODE = 'acceptEdits'

/** The permission mode a team has when nothing sets one: a team that writes has its edits accepted. */
const usualMode = (paths: readonly string[]): string => (paths.length > 0 ? WRITING_MODE : '')

const BUILTIN_STAGES = ['design', 'build', 'tests', 'review']

/** Each run in a worktree of its own under .atelier/worktrees, on atelier/<its layer's name>. */
const WORKTREE: Worktree = {
  enabled: true,
  dir: '.atelier/worktrees',
  branch: 'atelier/{name}',
  create: '',
  setup: '',
  teardown: '',
  timeoutSeconds: 600,
  ignore: [],
}

/**
 * What no layer's commit should hold, whatever the project's .gitignore says:
 * caches, virtualenvs, dependencies, editor and merge leftovers. A run's
 * tests make them (Python's __pycache__ above all) after the build, and no
 * team may add a .gitignore. Build outputs are left out: some projects commit
 * them.
 */
export const JUNK = [
  '__pycache__/',
  '*.py[cod]',
  '.pytest_cache/',
  '.mypy_cache/',
  '.ruff_cache/',
  '.tox/',
  '.venv/',
  'node_modules/',
  '.DS_Store',
  'Thumbs.db',
  '*.swp',
  '*~',
  '*.orig',
  '*.rej',
]

/**
 * One of the four stages the mod ships, as a name alone gives it, in a
 * config of those rounds and that orchestrator: the tests stage sends back
 * max_rounds times, and the build's orchestrator is the config's. Undefined
 * for any other name.
 */
const builtinStage = (name: string, maxRounds: number, orchestrator: Solo): StageDef | undefined => {
  const stage: StageDef = { name, isBuiltin: true, description: '', mode: 'parallel', orchestrator: null, run: '', sendsBack: null, decisions: null }

  switch (name) {
    case 'design':
      return { ...stage, description: 'with you, before the run', mode: 'lead' }
    case 'build':
      return { ...stage, description: 'task by task', mode: 'orchestrated', orchestrator: { ...orchestrator } }
    // Its run left empty is the project's test commands: test.command and the
    // teams' own.
    case 'tests':
      return { ...stage, description: 'the test command', mode: 'command', sendsBack: { to: 'build', rounds: maxRounds, then: 'ask' } }
    case 'review':
      return { ...stage, description: 'once the tests pass', sendsBack: { to: 'build', rounds: 1, then: 'continue' }, decisions: 'end' }
    default:
      return undefined
  }
}

/** A stage of the project's own before its entry says anything: it only hands over. */
const ownStage = (name: string): StageDef => ({ name, isBuiltin: false, description: '', mode: 'parallel', orchestrator: null, run: '', sendsBack: null, decisions: null })

/** The pipeline a config of those rounds and that orchestrator has when it names none. */
const defaultStages = (maxRounds: number, orchestrator: Solo): StageDef[] =>
  BUILTIN_STAGES.map(name => builtinStage(name, maxRounds, orchestrator)).filter(stage => stage !== undefined)

export const DEFAULT_CONFIG: Config = {
  maxRounds: 3,
  agentTimeoutMinutes: 60,
  maxRuns: 3,
  boardRefreshSeconds: 3,
  test: { command: '', timeoutSeconds: 600 },
  leadPrompt: '',
  leadArtifact: false,
  orchestrator: { ...SOLO },
  stages: defaultStages(3, SOLO),
  teams: [
    {
      ...TEAM,
      name: 'critics',
      base: 'critics',
      stage: 'design',
      description: 'Challenge a design before anything is built, one angle each.',
      min: 0,
      max: 3,
      angles: [
        { name: 'feasibility', focus: 'Can this be built as written in this codebase? What is missing, underestimated or in conflict with what exists?' },
        { name: 'simplicity', focus: 'What can be removed or made smaller without losing what the person asked for?' },
        { name: 'contract', focus: 'Is the interface contract exact enough for teams that cannot talk to each other to meet: paths, names, signatures, errors, edge cases?' },
      ],
    },
    {
      ...TEAM,
      name: 'implementers',
      base: 'implementers',
      stage: 'build',
      description: 'Write the code of each task, never the tests.',
      min: 1,
      max: 2,
      permissionMode: WRITING_MODE,
      paths: ['src/**', 'lib/**'],
    },
    {
      ...TEAM,
      name: 'testers',
      base: 'testers',
      stage: 'build',
      description: 'Write the tests of each task from the contract, never the code.',
      min: 1,
      max: 2,
      permissionMode: WRITING_MODE,
      paths: ['tests/**', 'test/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*', '**/test_*.py', '**/*_test.*'],
    },
    {
      ...TEAM,
      name: 'reviewers',
      base: 'reviewers',
      stage: 'review',
      description: 'Read the result of a run once its tests pass, one angle each.',
      min: 1,
      max: 3,
      // What they let through is what the person gets: the strongest model.
      model: 'fable',
      angles: [
        { name: 'spec', focus: 'Does the code do what the spec says, all of it and nothing else? List each departure.' },
        { name: 'correctness', focus: 'Bugs, unhandled errors and edge cases, races, unsafe input handling.' },
        { name: 'tests', focus: 'Do the tests check the behaviour the spec states, or only that the code runs? What is not covered?' },
      ],
    },
  ],
  worktree: { ...WORKTREE },
}

/** The agent type of a team: atelier:<this>. The built-in teams read in the singular. */
export const agentName = (team: Team): string =>
  ({ critics: 'critic', implementers: 'implementer', testers: 'tester', reviewers: 'reviewer' })[team.name] ?? team.name

/** Whether a team writes: it owns paths. One with none reads, and writes nothing. */
export const writes = (team: Team): boolean => team.paths.length > 0

/** The teams of a stage that are on. */
export const teamsAt = (config: Config, stage: Stage): Team[] =>
  config.stages.some(item => item.name === stage) ? config.teams.filter(team => team.stage === stage && team.max > 0) : []

/** The stage of the design lead, the person's own session; null in a pipeline without design. */
export const leadStageOf = (stages: readonly StageDef[]): StageDef | null => stages.find(stage => stage.mode === 'lead') ?? null

/**
 * The stages a run goes through, in order: those after the lead's (stages
 * are the config's, or a run's own). A stage that is not a command and has no
 * team on has nothing to do, and is passed over. None is a workflow that ends
 * at design.
 */
export const runStagesOf = (config: Config, stages: readonly StageDef[] = config.stages): StageDef[] => {
  const lead = stages.findIndex(stage => stage.mode === 'lead')

  return stages.slice(lead + 1).filter(stage => stage.mode === 'command' || teamsAt(config, stage.name).length > 0)
}

/**
 * Every command that runs the project's tests: test.command, then the own
 * command of each team that writes and is on.
 */
export const testCommandsOf = (config: Config): string[] => [
  ...(config.test.command === '' ? [] : [config.test.command]),
  ...config.teams.filter(team => writes(team) && teamsAt(config, team.stage).includes(team) && team.test.command !== '').map(team => team.test.command),
]

/** What a command stage runs, one after the other: its own command, or for the built-in tests left without one, the project's test commands. */
export const commandsOf = (config: Config, stage: StageDef): string[] => (stage.run !== '' ? [stage.run] : stage.mode === 'command' ? testCommandsOf(config) : [])

/** The teams of the lead's stage that are on: those the lead calls in on a spec. */
export const leadTeamsOf = (config: Config): Team[] => {
  const lead = leadStageOf(config.stages)

  return lead === null ? [] : teamsAt(config, lead.name)
}

/**
 * The teams that take tasks in a run through those stages: the teams that
 * write, at a stage with an orchestrator to hand them out. None: the run
 * starts from the spec alone.
 */
export const taskTeamsOf = (config: Config, stages: readonly StageDef[] = config.stages): Team[] =>
  runStagesOf(config, stages)
    .filter(stage => stage.mode === 'orchestrated')
    .flatMap(stage => teamsAt(config, stage.name).filter(writes))

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']
const STAGE_KEYS = ['name', 'description', 'orchestrator', 'run', 'sends_back', 'decisions']
const STAGE_ORCHESTRATOR_KEYS = ['model', 'effort', 'prompt', 'skills']
const SENDS_BACK_KEYS = ['to', 'rounds', 'then']
const THENS: readonly SendsBack['then'][] = ['continue', 'stop', 'ask']
const DECISIONS: readonly NonNullable<StageDef['decisions']>[] = ['end', 'now']
// Names a run's log gives its other parts.
const NOT_STAGES = ['orchestrator', 'lead']
const MOST_ROUNDS = 5
const NAME = /^[a-z][a-z0-9_-]{0,39}$/
const SOLO_KEYS = ['model', 'effort', 'prompt', 'permission_mode', 'skills']
// What a built-in team's entry hands down to the teams that extend it in the base.
const HANDED_DOWN = ['model', 'effort', 'permission_mode', 'min', 'max', 'tools', 'disallowed_tools', 'skills', 'claude_md']
const TEAM_KEYS = [...SOLO_KEYS, 'stage', 'extends', 'description', 'min', 'max', 'paths', 'test', 'angles', 'tools', 'disallowed_tools', 'claude_md']
const TAKEN = ['lead', 'orchestrator', 'critic', 'implementer', 'tester', 'reviewer']
const MOST_AGENTS = 8
const WORKTREE_KEYS = ['enabled', 'dir', 'branch', 'create', 'setup', 'teardown', 'timeout_seconds', 'ignore']
const NO_TASK_COMMAND = ' is no longer used: the tests stage runs the whole suite'

type Fields = Record<string, unknown>

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads the project's atelier.yml. A key left out keeps its default; a value
 * of the wrong kind keeps it too and is named in problems, as is a key the
 * mod does not know, so a typo is not silently a default. A team under a
 * name the mod does not ship is the project's own: it needs a stage and its
 * instructions.
 */
/**
 * Reads a config file over a base: a key the file leaves out keeps the base's
 * value. A project's own file reads over the defaults; a config kept outside
 * the project reads over what was read off the project.
 */
export const parseConfig = (text: string, base: Config = DEFAULT_CONFIG): { config: Config; problems: string[] } => {
  const problems: string[] = []
  let root: unknown

  try {
    root = load(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)

    return { config: base, problems: ['not valid YAML: ' + (message.split('\n')[0] ?? '')] }
  }

  if (root === null || root === undefined) {
    return { config: base, problems }
  }

  if (!isFields(root)) {
    return { config: base, problems: ['the file must hold a mapping at its top level'] }
  }

  const fieldsAt = (owner: Fields, key: string, where: string, known?: readonly string[]): Fields => {
    const value = owner[key]

    if (value === undefined || value === null) {
      return {}
    }

    if (!isFields(value)) {
      problems.push(where + ' must be a mapping')

      return {}
    }

    for (const name of Object.keys(value)) {
      if (known !== undefined && !known.includes(name)) {
        problems.push(where + '.' + name + ' is not a key atelier knows')
      }
    }

    return value
  }

  const textAt = (owner: Fields, key: string, where: string, fallback: string, among?: readonly string[]): string => {
    const value = owner[key]

    if (value === undefined || value === null) {
      return fallback
    }

    if (typeof value !== 'string') {
      problems.push(where + '.' + key + ' must be a text')

      return fallback
    }

    if (among !== undefined && value.trim() !== '' && !among.includes(value.trim())) {
      problems.push(where + '.' + key + ' must be one of ' + among.join(', '))

      return fallback
    }

    return value.trim()
  }

  const numberAt = (owner: Fields, key: string, where: string, fallback: number, min: number, max: number): number => {
    const value = owner[key]

    if (value === undefined || value === null) {
      return fallback
    }

    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      problems.push(where + '.' + key + ' must be a whole number from ' + min + ' to ' + max)

      return fallback
    }

    return value
  }

  const boolAt = (owner: Fields, key: string, where: string, fallback: boolean): boolean => {
    const value = owner[key]

    if (value === undefined || value === null) {
      return fallback
    }

    if (typeof value !== 'boolean') {
      problems.push(where + '.' + key + ' must be true or false')

      return fallback
    }

    return value
  }

  const listAt = (owner: Fields, key: string, where: string, fallback: string[]): string[] => {
    const value = owner[key]

    if (value === undefined || value === null) {
      return fallback
    }

    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
      problems.push(where + '.' + key + ' must be a list of texts')

      return fallback
    }

    return value.map(item => String(item).trim()).filter(item => item !== '')
  }

  const anglesAt = (owner: Fields, where: string, fallback: Angle[]): Angle[] => {
    const value = owner.angles

    if (value === undefined || value === null) {
      return fallback
    }

    if (!Array.isArray(value)) {
      problems.push(where + '.angles must be a list')

      return fallback
    }

    const angles: Angle[] = []

    for (const item of value) {
      if (typeof item === 'string' && item.trim() !== '') {
        angles.push({ name: item.trim(), focus: '' })
      } else if (isFields(item) && typeof item.name === 'string' && item.name.trim() !== '') {
        angles.push({ name: item.name.trim(), focus: typeof item.focus === 'string' ? item.focus.trim() : '' })
      } else {
        problems.push(where + '.angles holds an entry with no name')
      }
    }

    return angles
  }

  const soloAt = (fields: Fields, where: string, fallback: Solo): Solo => ({
    model: textAt(fields, 'model', where, fallback.model),
    effort: textAt(fields, 'effort', where, fallback.effort, EFFORTS),
    prompt: textAt(fields, 'prompt', where, fallback.prompt),
    permissionMode: textAt(fields, 'permission_mode', where, fallback.permissionMode, MODES),
    skills: listAt(fields, 'skills', where, fallback.skills),
  })

  const teamAt = (fields: Fields, where: string, base: Team): Team => {
    let max = numberAt(fields, 'max', where, base.max, 0, MOST_AGENTS)
    // A max set under the default min takes the min down with it: max: 0 alone turns a team off.
    let min = fields.min === undefined || fields.min === null ? Math.min(base.min, max) : numberAt(fields, 'min', where, base.min, 0, MOST_AGENTS)

    if (min > max) {
      problems.push(where + '.min is over its max')
      min = base.min
      max = base.max
    }

    const own = fieldsAt(fields, 'test', where + '.test', ['command', 'task_command'])

    if (typeof own.task_command === 'string' && own.task_command.trim() !== '') {
      problems.push(where + '.test.task_command' + NO_TASK_COMMAND)
    }

    const solo = soloAt(fields, where, base)
    const paths = listAt(fields, 'paths', where, base.paths)
    // A team that writes has its edits accepted unless something sets its
    // mode: one that was at the usual mode of its paths follows its paths.
    const followsPaths = (fields.permission_mode === undefined || fields.permission_mode === null) && base.permissionMode === usualMode(base.paths)

    return {
      ...base,
      ...solo,
      permissionMode: followsPaths ? usualMode(paths) : solo.permissionMode,
      test: { command: textAt(own, 'command', where + '.test', base.test.command) },
      description: textAt(fields, 'description', where, base.description),
      min,
      max,
      paths,
      angles: anglesAt(fields, where, base.angles),
      tools: listAt(fields, 'tools', where, base.tools),
      disallowedTools: listAt(fields, 'disallowed_tools', where, base.disallowedTools),
      claudeMd: boolAt(fields, 'claude_md', where, base.claudeMd),
    }
  }

  for (const name of Object.keys(root)) {
    if (!['max_rounds', 'agent_timeout_minutes', 'max_runs', 'test', 'board', 'lead', 'orchestrator', 'stages', 'teams', 'worktree'].includes(name)) {
      problems.push(name + ' is not a key atelier knows')
    }
  }

  // Read before the stages: they are the defaults of the tests stage's rounds
  // and of every stage's orchestrator.
  const maxRounds = numberAt(root, 'max_rounds', 'the file', base.maxRounds, 1, MOST_ROUNDS)
  const orchestrator = soloAt(fieldsAt(root, 'orchestrator', 'orchestrator', SOLO_KEYS), 'orchestrator', base.orchestrator)
  const builtins = base.teams.filter(team => team.isBuiltin)
  const listed = fieldsAt(root, 'teams', 'teams')

  // Where the base gave each toolchain a team of its own that extends a
  // built-in one, what the file says of the built-in team is said of them:
  // who runs them and how many, not their files. The built-in team stays as
  // the base has it, off.
  const heirsOf = (name: string): Team[] => base.teams.filter(team => !team.isBuiltin && team.base === name)

  // The base's teams are read before the stages: their stage is not the
  // file's to change, and a stage the file makes a command must have none on.
  const teams = base.teams.map(team => {
    const where = 'teams.' + team.name
    const fields = fieldsAt(listed, team.name, where, TEAM_KEYS)

    if (fields.stage !== undefined && fields.stage !== team.stage) {
      problems.push(where + '.stage is ' + team.stage + ' and cannot be changed')
    }

    if (team.isBuiltin && heirsOf(team.name).length > 0) {
      return team
    }

    const parent = team.isBuiltin ? undefined : builtins.find(item => item.name === team.base)

    if (parent === undefined) {
      return teamAt(fields, where, team)
    }

    const said = fieldsAt(listed, parent.name, 'teams.' + parent.name, TEAM_KEYS)
    const handed = Object.fromEntries(Object.entries(said).filter(([key]) => HANDED_DOWN.includes(key)))
    const under = teamAt(handed, 'teams.' + parent.name, team)
    const more = typeof said.prompt === 'string' ? said.prompt.trim() : ''

    return teamAt(fields, where, { ...under, prompt: [under.prompt, more].filter(part => part !== '').join('\n\n') })
  })

  /**
   * A stage of the base as this file reads it: what followed the base's
   * max_rounds and orchestrator follows the file's. A stage's own value that
   * happens to equal the base's is read as following it.
   */
  const follow = (stage: StageDef): StageDef => {
    const own = stage.orchestrator
    const usual = base.orchestrator
    const sendsBack = stage.sendsBack

    return {
      ...stage,
      orchestrator:
        own === null
          ? null
          : {
              model: own.model === usual.model ? orchestrator.model : own.model,
              effort: own.effort === usual.effort ? orchestrator.effort : own.effort,
              prompt: own.prompt === usual.prompt ? orchestrator.prompt : own.prompt,
              // Not a key of a stage's: always the config's.
              permissionMode: orchestrator.permissionMode,
              skills: JSON.stringify(own.skills) === JSON.stringify(usual.skills) ? orchestrator.skills : own.skills,
            },
      sendsBack: stage.isBuiltin && stage.name === 'tests' && sendsBack !== null && sendsBack.rounds === base.maxRounds ? { ...sendsBack, rounds: maxRounds } : sendsBack,
    }
  }

  /**
   * The pipeline: the list the file gives when this version can run it, else
   * the base's. A stage the list names keeps, of what it leaves out, what the
   * base or the mod has for it.
   */
  const stagesAt = (value: unknown): StageDef[] => {
    if (value === undefined || value === null) {
      return base.stages.map(follow)
    }

    if (!Array.isArray(value)) {
      problems.push('stages must be a list, in the order a run goes through them')

      return base.stages.map(follow)
    }

    const refused: string[] = []
    // Each stage, and whether its sends_back is the file's own: a default one
    // with nowhere to go is dropped, one the file writes is refused.
    const read: { stage: StageDef; sendsBackWritten: boolean }[] = []

    for (const item of value) {
      const fields = isFields(item) ? item : {}
      const name = typeof item === 'string' ? item.trim() : typeof fields.name === 'string' ? fields.name.trim() : ''
      const where = 'stages.' + name
      const builtin = builtinStage(name, maxRounds, orchestrator)

      if (name === '') {
        refused.push('stages holds an entry with no name')
        continue
      }

      if (!NAME.test(name) || NOT_STAGES.includes(name)) {
        refused.push(where + ': a stage\'s name is lower-case letters, digits, - and _, and none of ' + NOT_STAGES.join(', '))
        continue
      }

      const inherited = base.stages.find(stage => stage.name === name)
      const usual: StageDef = inherited !== undefined ? follow(inherited) : (builtin ?? ownStage(name))

      if (typeof item === 'string') {
        if (builtin === undefined) {
          refused.push(where + ': a name alone is one of ' + BUILTIN_STAGES.join(', ') + '; a stage of your own is a mapping (- name: ' + name + ')')
        } else {
          read.push({ stage: usual, sendsBackWritten: false })
        }

        continue
      }

      for (const key of Object.keys(fields)) {
        if (!STAGE_KEYS.includes(key)) {
          problems.push(where + '.' + key + ' is not a key atelier knows')
        }
      }

      // Who works inside the stage: the lead, an orchestrator, every team at
      // once (null), or a command.
      let inside: 'lead' | Solo | null = usual.mode === 'lead' ? 'lead' : usual.orchestrator
      const saidOrchestrator = fields.orchestrator

      if (saidOrchestrator === false) {
        inside = null
      } else if (saidOrchestrator === true) {
        inside = { ...orchestrator }
      } else if (saidOrchestrator === 'lead') {
        inside = 'lead'
      } else if (isFields(saidOrchestrator)) {
        for (const key of Object.keys(saidOrchestrator)) {
          if (!STAGE_ORCHESTRATOR_KEYS.includes(key)) {
            problems.push(where + '.orchestrator.' + key + ' is not a key atelier knows')
          }
        }

        inside = {
          model: textAt(saidOrchestrator, 'model', where + '.orchestrator', orchestrator.model),
          effort: textAt(saidOrchestrator, 'effort', where + '.orchestrator', orchestrator.effort, EFFORTS),
          prompt: textAt(saidOrchestrator, 'prompt', where + '.orchestrator', orchestrator.prompt),
          permissionMode: orchestrator.permissionMode,
          skills: listAt(saidOrchestrator, 'skills', where + '.orchestrator', orchestrator.skills),
        }
      } else if (saidOrchestrator !== undefined && saidOrchestrator !== null) {
        problems.push(where + '.orchestrator must be true, false, lead, or a mapping (model, effort, prompt, skills)')
      }

      let isCommand = usual.mode === 'command'
      let run = usual.run

      if (fields.run !== undefined && fields.run !== null) {
        if (typeof fields.run === 'string') {
          isCommand = true
          run = fields.run.trim()
        } else {
          problems.push(where + '.run must be a text')
        }
      }

      let sendsBack = usual.sendsBack
      let sendsBackWritten = false
      const saidSendsBack = fields.sends_back

      if (saidSendsBack === false) {
        sendsBack = null
      } else if (isFields(saidSendsBack)) {
        const at = where + '.sends_back'

        for (const key of Object.keys(saidSendsBack)) {
          if (!SENDS_BACK_KEYS.includes(key)) {
            problems.push(at + '.' + key + ' is not a key atelier knows')
          }
        }

        // What the entry leaves out of it is the stage's usual sends_back's.
        const to = textAt(saidSendsBack, 'to', at, usual.sendsBack?.to ?? '')
        const then = textAt(saidSendsBack, 'then', at, usual.sendsBack?.then ?? 'continue', THENS)

        sendsBack = {
          to,
          rounds: numberAt(saidSendsBack, 'rounds', at, usual.sendsBack?.rounds ?? 1, 1, MOST_ROUNDS),
          then: THENS.find(one => one === then) ?? 'continue',
        }
        sendsBackWritten = true

        if (to === '') {
          refused.push(at + '.to is needed: the name of a stage placed before ' + name)
          continue
        }
      } else if (saidSendsBack !== undefined && saidSendsBack !== null) {
        problems.push(where + '.sends_back must be a mapping (to, rounds, then), or false')
      }

      let decisions = usual.decisions
      const saidDecisions = fields.decisions

      if (saidDecisions === false) {
        decisions = null
      } else if (saidDecisions !== undefined && saidDecisions !== null) {
        const one = DECISIONS.find(item => item === saidDecisions)

        if (one === undefined) {
          problems.push(where + '.decisions must be end, now or false')
        } else {
          decisions = one
        }
      }

      if (name === 'design' && (inside !== 'lead' || isCommand)) {
        refused.push(where + ' is the lead\'s, your own session: it has neither an orchestrator nor a command')
        continue
      }

      if (inside === 'lead' && name !== 'design') {
        refused.push(where + '.orchestrator: lead is the design stage\'s alone, the lead being your own session')
        continue
      }

      if (isCommand && inside !== null) {
        refused.push(where + ': orchestrator and run together; a stage with run is a command, with no agent')
        continue
      }

      // The built-in tests stage left without a command runs the project's.
      if (isCommand && run === '' && !(builtin !== undefined && name === 'tests')) {
        refused.push(where + ' is a command and needs one: run: the command, through sh -c from the project\'s root')
        continue
      }

      const atIt = isCommand ? teams.filter(team => team.stage === name && team.max > 0).map(team => team.name) : []

      if (atIt.length > 0) {
        refused.push(where + ' is a command, where no team works, and ' + atIt.join(', ') + ' would: turn ' + (atIt.length === 1 ? 'it' : 'them') + ' off with max: 0')
        continue
      }

      read.push({
        stage: {
          name,
          isBuiltin: builtin !== undefined,
          description: textAt(fields, 'description', where, usual.description),
          mode: inside === 'lead' ? 'lead' : isCommand ? 'command' : inside === null ? 'parallel' : 'orchestrated',
          orchestrator: inside === 'lead' || isCommand ? null : inside,
          run: isCommand ? run : '',
          sendsBack,
          decisions,
        },
        sendsBackWritten,
      })
    }

    const names = read.map(({ stage }) => stage.name)

    // One stage at least, each once, design first if at all and the one
    // stage of the lead (checked above). Nothing else is a rule of order:
    // any stage may come anywhere after design, design alone is a workflow.
    if (refused.length === 0) {
      if (read.length === 0) {
        refused.push('stages must hold one stage at least: design alone is a workflow')
      }

      for (const name of new Set(names.filter((name, index) => names.indexOf(name) !== index))) {
        refused.push('stages names ' + name + ' twice')
      }

      if (names.includes('design') && names[0] !== 'design') {
        refused.push('stages: design comes first, before the run')
      }

      for (const [index, entry] of read.entries()) {
        const { stage, sendsBackWritten } = entry
        const to = stage.sendsBack?.to

        if (to === undefined) {
          continue
        }

        const target = read.slice(0, index).find(before => before.stage.name === to)?.stage

        if (target !== undefined && target.mode !== 'lead') {
          continue
        }

        // A built-in's usual sends_back with nobody before it to send to: the
        // stage just hands over (review alone after design).
        if (!sendsBackWritten) {
          entry.stage = { ...stage, sendsBack: null }
        } else if (target === undefined) {
          refused.push('stages.' + stage.name + '.sends_back.to: ' + to + ' is not a stage placed before ' + stage.name)
        } else {
          refused.push('stages.' + stage.name + '.sends_back.to: ' + to + ' is the lead\'s; a stage sends back to a stage of the run')
        }
      }
    }

    problems.push(...refused)

    return refused.length === 0 ? read.map(({ stage }) => stage) : base.stages.map(follow)
  }

  const stages = stagesAt(root.stages)
  const stageNames = stages.map(stage => stage.name).join(', ')
  const stageOf = (name: string): StageDef | undefined => stages.find(stage => stage.name === name)
  const notThere = (where: string, stage: string): string => where + ': ' + stage + ' is not one of the stages (' + stageNames + ')'
  const isCommandAt = (where: string, stage: string): string => where + '.stage: ' + stage + ' is a command, where no team works'
  const test = fieldsAt(root, 'test', 'test', ['command', 'task_command', 'timeout_seconds'])
  const board = fieldsAt(root, 'board', 'board', ['refresh_seconds'])
  const lead = fieldsAt(root, 'lead', 'lead', ['prompt', 'artifact'])
  const tree = fieldsAt(root, 'worktree', 'worktree', WORKTREE_KEYS)
  const treeDir = textAt(tree, 'dir', 'worktree', base.worktree.dir)
  const treeBranch = textAt(tree, 'branch', 'worktree', base.worktree.branch)

  if (treeDir === '') {
    problems.push('worktree.dir must name a folder')
  }

  // Each layer has a branch of its own: one name for all would be taken by the first.
  if (!treeBranch.includes('{name}')) {
    problems.push('worktree.branch must hold {name}, the layer\'s name: each layer has a branch of its own')
  }

  // One gitignore line each: a comment would do nothing, and a second line would be read as a pattern of its own.
  const treeIgnore = listAt(tree, 'ignore', 'worktree', base.worktree.ignore)
  const notPatterns = treeIgnore.filter(pattern => pattern.startsWith('#') || /[\r\n]/.test(pattern))

  if (notPatterns.length > 0) {
    problems.push('worktree.ignore holds one gitignore pattern per item, on one line and not a comment: ' + notPatterns.map(pattern => JSON.stringify(pattern)).join(', ') + ' left out')
  }

  if (typeof test.task_command === 'string' && test.task_command.trim() !== '') {
    problems.push('test.task_command' + NO_TASK_COMMAND)
  }

  for (const name of Object.keys(listed)) {
    const where = 'teams.' + name

    if (base.teams.some(team => team.name === name)) {
      continue
    }

    if (!NAME.test(name) || TAKEN.includes(name)) {
      problems.push(where + ': a team\'s name is lower-case letters, digits, - and _, and none of ' + TAKEN.join(', '))
      continue
    }

    const fields = fieldsAt(listed, name, where, TEAM_KEYS)
    const extended = textAt(fields, 'extends', where, '', builtins.map(team => team.name))
    const parent = builtins.find(team => team.name === extended)

    if (parent !== undefined) {
      // A built-in team's instructions and bounds under another name, with
      // files of its own, at its parent's stage or any other but a command.
      const stage = textAt(fields, 'stage', where, parent.stage)

      if (stageOf(stage) === undefined) {
        problems.push(notThere(where, stage))
        continue
      }

      if (stageOf(stage)?.mode === 'command') {
        problems.push(isCommandAt(where, stage))
        continue
      }

      // It writes where its parent does until it names paths of its own:
      // implementers under another name must still be able to write.
      teams.push(teamAt(fields, where, { ...parent, isBuiltin: false, name, stage }))
      continue
    }

    const stage = textAt(fields, 'stage', where, '')
    const team = teamAt(fields, where, { ...TEAM, isBuiltin: false, base: '', name, stage, description: '', min: 0, max: 1 })

    if (stage !== '' && stageOf(stage) === undefined) {
      problems.push(notThere(where, stage))
      continue
    }

    if (stageOf(stage)?.mode === 'command') {
      problems.push(isCommandAt(where, stage))
      continue
    }

    if (stage === '' || team.prompt === '') {
      problems.push(where + ' is a team of your own: it needs a stage (' + stages.filter(item => item.mode !== 'command').map(item => item.name).join(', ') + ') and a prompt, its instructions, or extends: one of ' + builtins.map(item => item.name).join(', '))
      continue
    }

    teams.push(team)
  }

  const config: Config = {
    maxRounds,
    agentTimeoutMinutes: numberAt(root, 'agent_timeout_minutes', 'the file', base.agentTimeoutMinutes, 1, 720),
    maxRuns: numberAt(root, 'max_runs', 'the file', base.maxRuns, 1, 8),
    boardRefreshSeconds: numberAt(board, 'refresh_seconds', 'board', base.boardRefreshSeconds, 1, 600),
    test: {
      command: textAt(test, 'command', 'test', base.test.command),
      // $.process.run waits ten minutes at most.
      timeoutSeconds: numberAt(test, 'timeout_seconds', 'test', base.test.timeoutSeconds, 1, 600),
    },
    leadPrompt: textAt(lead, 'prompt', 'lead', base.leadPrompt),
    leadArtifact: boolAt(lead, 'artifact', 'lead', base.leadArtifact),
    orchestrator,
    stages,
    teams,
    worktree: {
      enabled: boolAt(tree, 'enabled', 'worktree', base.worktree.enabled),
      dir: treeDir === '' ? base.worktree.dir : treeDir,
      branch: treeBranch.includes('{name}') ? treeBranch : base.worktree.branch,
      create: textAt(tree, 'create', 'worktree', base.worktree.create),
      setup: textAt(tree, 'setup', 'worktree', base.worktree.setup),
      teardown: textAt(tree, 'teardown', 'worktree', base.worktree.teardown),
      // $.process.run waits ten minutes at most.
      timeoutSeconds: numberAt(tree, 'timeout_seconds', 'worktree', base.worktree.timeoutSeconds, 1, 600),
      ignore: treeIgnore.filter(pattern => !notPatterns.includes(pattern)),
    },
  }

  // A built-in team's keys are read once for each team they are handed down to.
  return { config, problems: [...new Set(problems)] }
}

const pad = (name: string): string => ' '.repeat(Math.max(1, 22 - name.length))

/** One team as the file spells it. JSON's spelling of a text or a list is YAML's too. */
const teamLines = (team: Team, note: string, first: readonly string[] = []): string[] => [
  '  ' + team.name + ':' + pad(team.name) + '# ' + team.stage + ': ' + note,
  ...first,
  '    min: ' + team.min,
  '    max: ' + team.max,
  '    model: ' + JSON.stringify(team.model),
  '    effort: ' + team.effort,
  ...(team.permissionMode === '' ? [] : ['    permission_mode: ' + team.permissionMode + '   # its file edits are not asked about; default asks']),
  ...(team.prompt === '' ? [] : ['    prompt: ' + JSON.stringify(team.prompt)]),
  ...(team.paths.length === 0 ? [] : ['    paths: ' + JSON.stringify(team.paths)]),
  ...(team.test.command === '' ? [] : ['    test:', '      command: ' + JSON.stringify(team.test.command)]),
  ...(team.angles.length === 0 ? [] : ['    angles:', ...team.angles.flatMap(angle => ['      - name: ' + angle.name, '        focus: ' + JSON.stringify(angle.focus)])]),
  ...(team.skills.length === 0 ? [] : ['    skills: ' + JSON.stringify(team.skills)]),
  ...(team.claudeMd ? [] : ['    claude_md: false']),
  '',
]

const unique = (items: readonly string[]): string[] => [...new Set(items)]

const placeOf = (toolchain: Toolchain): string =>
  toolchain.label + (toolchain.root === '' ? '' : ' under ' + toolchain.root + '/')

/**
 * The config of a project as a file: every key, with what it means, set
 * from the toolchains found in it. With one toolchain the testers are its
 * testers; with several, each has a tester team of its own, which extends
 * the testers, and the tests are each team's command. With none, every key
 * is at its default.
 */
export const template = (toolchains: readonly Toolchain[] = []): string => {
  const [critics, implementers, testers, reviewers] = DEFAULT_CONFIG.teams
  const only = toolchains.length === 1 ? toolchains[0] : undefined
  const sources = unique(toolchains.flatMap(toolchain => toolchain.sources))

  if (critics === undefined || implementers === undefined || testers === undefined || reviewers === undefined) {
    return ''
  }

  return [
    '# atelier: the teams of this project\'s software factory.',
    '# Every key is optional; what is left out keeps the default shown here.',
    '# /atelier reload reads this file again; a run reads it as it starts.',
    ...(toolchains.length === 0
      ? []
      : ['#', '# Written from what this project holds:', ...toolchains.map(toolchain => '#   ' + placeOf(toolchain) + ' (' + toolchain.manifest + ')')]),
    '',
    'test:',
    '  # Run by the tests stage through sh -c, from the project\'s root.',
    only === undefined || only.test === '' ? '  command: ""            # for example: npm test' : '  command: ' + JSON.stringify(only.test),
    '  timeout_seconds: 600   # ten minutes at most',
    '',
    '# How long a stage waits for one agent\'s report.',
    'agent_timeout_minutes: ' + DEFAULT_CONFIG.agentTimeoutMinutes,
    '',
    '# How many runs may be under way at once in this session, 1 to 8: each works',
    '# in a layer of its own. A run in the session\'s folder, outside git, goes alone.',
    'max_runs: ' + DEFAULT_CONFIG.maxRuns,
    '',
    'board:',
    '  refresh_seconds: 3',
    '',
    '# The design lead is the main loop: its model and effort are the session\'s.',
    'lead:',
    '  prompt: ""             # added to its brief',
    '  artifact: false        # true: the lead opens an artifact for each design, to work on it with you',
    '',
    '# Inside a git repository each run works in a git worktree of its own, on a',
    '# branch of its own: one layer of the session\'s stack, stacked on the layer',
    '# made before it. Outside a git repository, or with enabled: false, a run',
    '# works in the session\'s folder.',
    'worktree:',
    '  enabled: ' + DEFAULT_CONFIG.worktree.enabled,
    '  dir: ' + DEFAULT_CONFIG.worktree.dir + '    # where atelier makes them, from the project\'s root',
    '  branch: ' + JSON.stringify(DEFAULT_CONFIG.worktree.branch) + '   # each layer\'s branch; {name} is the layer\'s name',
    '  create: ""                 # a command that makes the worktree in atelier\'s place',
    '  setup: ""                  # run in a new worktree, before the first stage',
    '  teardown: ""               # run in a worktree before /atelier drop removes it',
    '  timeout_seconds: ' + DEFAULT_CONFIG.worktree.timeoutSeconds + '       # for each of those commands; ten minutes at most',
    '  ignore: []                 # gitignore patterns kept out of the layers\' commits, beside atelier\'s own',
    '  # They run through sh -c and are given ATELIER_LAYER, ATELIER_BRANCH, ATELIER_BASE',
    '  # (the ref the layer starts from), ATELIER_WORKTREE, ATELIER_RUN and ATELIER_ROOT.',
    '  # create runs from the project\'s root, and atelier finds the worktree it made',
    '  # by its branch. With Worktrunk:',
    '  # create: wt switch --create "$ATELIER_BRANCH" --base "$ATELIER_BASE" --no-cd --yes',
    '  # Kept out of the layers\' commits by git itself, in every worktree of the',
    '  # repository: __pycache__/, *.py[cod], node_modules/, .DS_Store and the like,',
    '  # then the patterns of ignore. atelier keeps them in a block of .git/info/exclude',
    '  # and adds no file to the project; a file the project already tracks stays tracked.',
    '',
    '# What every stage\'s orchestrator has, unless the stage sets its own.',
    'orchestrator:',
    '  model: ' + JSON.stringify(DEFAULT_CONFIG.orchestrator.model) + '          # an alias or a full id; "" is the session\'s subagent default',
    '  effort: ' + DEFAULT_CONFIG.orchestrator.effort + '         # low, medium, high, xhigh, max',
    '  prompt: ""             # added to its instructions',
    '  skills: []             # loaded before it starts, named as /skills lists them',
    '',
    '# The stages a run goes through, in order, as the jobs of a CI pipeline: atelier',
    '# moves the run from one to the next. A stage gets the spec and the reports of the',
    '# stages before it, and gives a report and a verdict. A name alone is one of the',
    '# four built-in stages, with its usual settings:',
    '#   design   yours and the lead\'s, before the run: first, when there.',
    '#   build    an orchestrator hands its teams the tasks.',
    '#   tests    test.command above and the teams\' own; when they fail, it sends back',
    '#            to build up to ' + DEFAULT_CONFIG.maxRounds + ' times, then asks you.',
    '#   review   its teams read the result; it sends back to build once, then goes on,',
    '#            and keeps what takes your decision for the end of the run.',
    '# A stage of your own is a mapping, and so is a built-in one you change; a key',
    '# left out of a built-in one keeps its usual setting:',
    '#   name          lower-case letters, digits, - and _',
    '#   description   one line',
    '#   orchestrator  true: an agent of the stage splits the work among its teams, with',
    '#                 the settings above; a mapping (model, effort, prompt, skills): over them.',
    '#                 false or left out: each team that is on gets the same input, at once.',
    '#   run           a command, through sh -c from the project\'s root: the stage is that',
    '#                 command, with no agent and no team, and its exit code the verdict.',
    '#   sends_back    where the stage sends what fails, or false for nowhere:',
    '#                   to      a stage placed before this one, which works again',
    '#                   rounds  1 to 5 (default 1): how many times in a run',
    '#                   then    once they are used: continue (default), stop, or ask you',
    '#   decisions     end: what its teams find that takes your decision reaches you as',
    '#                 the run ends; now: the run waits for your answer; false: none.',
    '# A stage that declares nothing hands over to the next. After design the stages',
    '# come in any order and each may be left out: design alone is a workflow.',
    'stages:',
    ...DEFAULT_CONFIG.stages.map(stage => '  - ' + stage.name),
    '  # - name: qa',
    '  #   description: Run the app and try the main paths.',
    '  #   sends_back: { to: build, rounds: 1, then: ask }',
    '',
    '# A team works at one stage of that list, any but a command: the four below at',
    '# design, build and review. A built-in team whose stage is left out of the list',
    '# is not in force. For each team:',
    '#   stage            for a team of your own, the name of its stage. One that extends',
    '#                    a built-in team may sit at any stage.',
    '#   min, max         the fewest and the most agents at once; max: 0 turns it off.',
    '#                    design: min is how many must have read a spec before a run starts.',
    '#   model, effort    as for the orchestrator',
    '#   prompt           added to the team\'s instructions; for a team of your own, its instructions',
    '#   paths            the globs the team owns, which no other team writes (all may read',
    '#                    them). A team with paths writes; one with none reads, and writes',
    '#                    nothing. A path several teams claim goes to the one declared last.',
    '#   permission_mode  default, acceptEdits, plan, auto, dontAsk, bypassPermissions; "" is the session\'s.',
    '#                    A team that writes has acceptEdits unless set: its agents work in the background.',
    '#   test             command: the team\'s own tests, run by the tests stage beside test.command',
    '#   angles           one agent per angle (name, focus)',
    '#   tools, disallowed_tools   the only tools its agents may call, and tools withheld',
    '#   skills           skills loaded into each of its agents before it starts, named as /skills lists them',
    '#   claude_md        false: its agents start without the CLAUDE.md files (yours, the project\'s); default true',
    'teams:',
    ...teamLines(critics, 'challenge the spec, one angle each'),
    ...teamLines(
      {
        ...implementers,
        prompt: toolchains.length === 0 ? '' : 'This project: ' + toolchains.map(placeOf).join('; ') + '.',
        paths: sources.length === 0 ? implementers.paths : sources,
      },
      'write the code, never the tests',
    ),
    ...(toolchains.length > 1
      ? [
          // One tester team per toolchain: the built-in one stands down.
          ...teamLines({ ...testers, min: 0, max: 0 }, 'off here: each toolchain has its testers, below'),
          ...toolchains.flatMap(toolchain =>
            teamLines(
              { ...testers, name: toolchain.team, prompt: toolchain.notes, paths: toolchain.tests, test: { command: toolchain.test } },
              'the tests of ' + placeOf(toolchain),
              ['    extends: testers', '    description: ' + JSON.stringify('Write the tests of ' + (toolchain.root === '' ? 'the ' + toolchain.label + ' code' : toolchain.root + '/ (' + toolchain.label + ')') + ' from the contract, never the code.')],
            ),
          ),
        ]
      : teamLines(
          only === undefined ? testers : { ...testers, prompt: only.notes, paths: only.tests.length === 0 ? testers.paths : only.tests },
          'write the tests, never the code',
        )),
    ...teamLines(reviewers, 'read the result, one angle each'),
    '  # A team of your own takes any other name. It extends a built-in team',
    '  # (extends: testers), or has a stage and a prompt of its own:',
    '  # docs:',
    '  #   stage: build',
    '  #   description: Write the user documentation of each task.',
    '  #   prompt: |',
    '  #     Write or update the page of each task under docs/, from the contract.',
    '  #   min: 0',
    '  #   max: 1',
    '  #   model: sonnet',
    '  #   effort: medium',
    '  #   paths: ["docs/**"]',
    '  # security:',
    '  #   stage: review',
    '  #   description: Read the change for security problems.',
    '  #   prompt: Look for injection, missing authorisation checks and secrets in the code.',
    '  #   min: 0',
    '  #   max: 1',
    '',
  ].join('\n')
}

/**
 * The starter of a config kept outside any project: nothing is set, so that
 * what is read off each project shows through.
 */
export const GLOBAL_TEMPLATE = [
  '# atelier: a config of your own, kept outside any project.',
  '#',
  '# It applies to a project that has no .atelier/atelier.yml. What atelier reads',
  '# off the project comes first (its tests, its paths, one tester team for each',
  '# toolchain), and what is set here is laid over it. So keep here what is',
  '# yours rather than the project\'s: models, efforts, how many agents, extra',
  '# instructions. Every key of .atelier/atelier.yml can be set; a key left out',
  '# is left as the project has it.',
  '#',
  '# default.yml applies to every such project. A file of another name applies',
  '# to the repositories you chose it for with /atelier use <name>, in every',
  '# worktree of theirs.',
  '',
  '# orchestrator:',
  '#   model: opus          # an alias or a full id; "" is the session\'s subagent default',
  '#   effort: medium       # low, medium, high, xhigh, max',
  '',
  '# worktree:',
  '#   # Worktrunk makes each run\'s worktree, and setup prepares it:',
  '#   create: wt switch --create "$ATELIER_BRANCH" --base "$ATELIER_BASE" --no-cd --yes',
  '#   setup: npm ci',
  '',
  'teams:',
  '  # What is said of testers is said of each toolchain\'s tester team too.',
  '  # implementers:',
  '  #   model: opus',
  '  #   effort: medium',
  '  #   max: 2',
  '  # testers:',
  '  #   effort: medium',
  '  # reviewers:',
  '  #   model: fable',
  '  #   effort: medium',
  '  #   min: 1',
  '  #   max: 3',
  '  # critics:',
  '  #   max: 3',
  '',
].join('\n')

// A stage's name as YAML reads it back: plain, but for the few it would read as something else.
const nameOf = (name: string): string => (['null', 'true', 'false'].includes(name) ? JSON.stringify(name) : name)

/**
 * One stage of a list as the file spells it: each key that differs from what
 * its name gives at that place, after those stages; a name alone for a
 * built-in one where none does. sends_back: false and decisions: false take
 * away what a built-in stage has.
 */
const stageLines = (stage: StageDef, before: readonly StageDef[], config: Config): string[] => {
  const builtin = builtinStage(stage.name, config.maxRounds, config.orchestrator)
  const to = builtin?.sendsBack?.to
  // A built-in's usual sends_back with nobody before it to send to is none, as parseConfig reads it.
  const usual =
    builtin === undefined
      ? ownStage(stage.name)
      : to !== undefined && !before.some(item => item.name === to && item.mode !== 'lead')
        ? { ...builtin, sendsBack: null }
        : builtin
  const own = stage.orchestrator
  const lines: string[] = []

  if (stage.description !== usual.description) {
    lines.push('description: ' + JSON.stringify(stage.description))
  }

  if (stage.mode === 'orchestrated' && own !== null) {
    const keys = (['model', 'effort', 'prompt', 'skills'] as const).filter(key => JSON.stringify(own[key]) !== JSON.stringify(config.orchestrator[key]))

    if (keys.length > 0) {
      lines.push('orchestrator:', ...keys.map(key => '  ' + key + ': ' + JSON.stringify(own[key])))
    } else if (usual.mode !== 'orchestrated') {
      lines.push('orchestrator: true')
    }
  } else if (usual.mode === 'orchestrated') {
    lines.push('orchestrator: false')
  }

  if (stage.mode === 'command' && (usual.mode !== 'command' || stage.run !== usual.run)) {
    lines.push('run: ' + JSON.stringify(stage.run))
  }

  if (JSON.stringify(stage.sendsBack) !== JSON.stringify(usual.sendsBack)) {
    lines.push(
      stage.sendsBack === null
        ? 'sends_back: false'
        : 'sends_back: { to: ' + nameOf(stage.sendsBack.to) + ', rounds: ' + stage.sendsBack.rounds + ', then: ' + stage.sendsBack.then + ' }',
    )
  }

  if (stage.decisions !== usual.decisions) {
    lines.push('decisions: ' + (stage.decisions ?? 'false'))
  }

  return builtin !== undefined && lines.length === 0 ? ['  - ' + nameOf(stage.name)] : ['  - name: ' + nameOf(stage.name), ...lines.map(line => '    ' + line)]
}

/**
 * What a config sets apart from the defaults, of what is the person's rather
 * than the project's: who runs each team and how many, the rounds and the
 * timeouts, whether the lead opens an artifact, the stages, how worktrees are
 * made (their hooks included). As a file to keep outside any project; null when nothing differs.
 * Paths, test commands, prompts and the teams of a project's own are left
 * out: a file that held them would carry one project into every other. The
 * stages are the exception: a list is written whole, each stage with every
 * key that differs from what its name gives, its command and its
 * orchestrator's prompt too, or it would read back as another pipeline.
 */
export const portable = (config: Config): string | null => {
  const differing = (pairs: readonly [key: string, value: string | number, usual: string | number][], indent: string): string[] =>
    pairs.filter(([, value, usual]) => value !== usual).map(([key, value]) => indent + key + ': ' + (value === '' ? '""' : value))
  const solo = (mine: Solo, usual: Solo): [string, string | number, string | number][] => [
    ['model', mine.model, usual.model],
    ['effort', mine.effort, usual.effort],
    ['permission_mode', mine.permissionMode, usual.permissionMode],
  ]
  const top = differing(
    [
      ['max_rounds', config.maxRounds, DEFAULT_CONFIG.maxRounds],
      ['agent_timeout_minutes', config.agentTimeoutMinutes, DEFAULT_CONFIG.agentTimeoutMinutes],
      ['max_runs', config.maxRuns, DEFAULT_CONFIG.maxRuns],
    ],
    '',
  )
  const timeout = differing([['timeout_seconds', config.test.timeoutSeconds, DEFAULT_CONFIG.test.timeoutSeconds]], '  ')
  const refresh = differing([['refresh_seconds', config.boardRefreshSeconds, DEFAULT_CONFIG.boardRefreshSeconds]], '  ')
  const lead = config.leadArtifact === DEFAULT_CONFIG.leadArtifact ? [] : ['  artifact: ' + config.leadArtifact]
  const orchestrator = differing(solo(config.orchestrator, DEFAULT_CONFIG.orchestrator), '  ')
  // How the person's worktrees are made, their hooks included: theirs, whatever the project.
  const usualTree = DEFAULT_CONFIG.worktree
  const tree = [
    ...(config.worktree.enabled === usualTree.enabled ? [] : ['  enabled: ' + config.worktree.enabled]),
    ...(['dir', 'branch', 'create', 'setup', 'teardown'] as const)
      .filter(key => config.worktree[key] !== usualTree[key])
      .map(key => '  ' + key + ': ' + JSON.stringify(config.worktree[key])),
    ...differing([['timeout_seconds', config.worktree.timeoutSeconds, usualTree.timeoutSeconds]], '  '),
    ...(JSON.stringify(config.worktree.ignore) === JSON.stringify(usualTree.ignore) ? [] : ['  ignore: ' + JSON.stringify(config.worktree.ignore)]),
  ]
  // The whole list, once it differs: a pipeline is not laid over another stage by stage.
  const stages =
    JSON.stringify(config.stages) === JSON.stringify(defaultStages(config.maxRounds, config.orchestrator))
      ? []
      : config.stages.flatMap((stage, index) => stageLines(stage, config.stages.slice(0, index), config))
  const teams = DEFAULT_CONFIG.teams.flatMap(usual => {
    const own = config.teams.find(team => team.name === usual.name)
    // Where each toolchain has a team of its own, the built-in one is off and
    // they hold who runs it and how many: off is the project's, not the person's.
    const heir = config.teams.find(team => !team.isBuiltin && team.base === usual.name)
    const mine = own !== undefined && own.max === 0 && heir !== undefined ? heir : own
    const lines = mine === undefined ? [] : differing([['min', mine.min, usual.min], ['max', mine.max, usual.max], ...solo(mine, usual)], '    ')

    return lines.length === 0 ? [] : ['  ' + usual.name + ':', ...lines]
  })
  const body = [
    ...top,
    ...(timeout.length === 0 ? [] : ['test:', ...timeout]),
    ...(refresh.length === 0 ? [] : ['board:', ...refresh]),
    ...(lead.length === 0 ? [] : ['lead:', ...lead]),
    ...(orchestrator.length === 0 ? [] : ['orchestrator:', ...orchestrator]),
    ...(tree.length === 0 ? [] : ['worktree:', ...tree]),
    ...(stages.length === 0
      ? []
      : [
          '# The whole pipeline, in order: design first when there, then the others in',
          '# any order. A key left out of a built-in stage keeps its usual setting.',
          'stages:',
          ...stages,
        ]),
    ...(teams.length === 0 ? [] : ['teams:', ...teams]),
  ]

  return body.length === 0
    ? null
    : [
        '# atelier: a config of your own, kept outside any project.',
        '#',
        '# It applies to a project that has no .atelier/atelier.yml, laid over what',
        '# atelier reads off that project. It holds what a project\'s file set apart',
        '# from the defaults, of what is yours: models, efforts, how many agents,',
        '# permission modes, rounds and timeouts, the stages, how worktrees are made.',
        '# Every other key of .atelier/atelier.yml can be set here too; a key left',
        '# out is left as the project has it.',
        '',
        ...body,
        '',
      ].join('\n')
}

/** The file of a project nothing was found in: every key at its default. */
export const TEMPLATE = template()
