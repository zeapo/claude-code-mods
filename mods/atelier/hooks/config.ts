import type { Stage } from '../types'
import type { Toolchain } from './detect'
import { load } from './vendor/js-yaml.mjs'

/** One angle an agent of a design or review team reads from. */
export type Angle = { name: string; focus: string }

/** What the orchestrator and every team set; an empty model is the session's subagent default. */
export type Solo = {
  model: string
  effort: string
  /** Added to its own instructions; for a team of the project's, its instructions whole. */
  prompt: string
  /** How its permission asks are decided; empty: as the session's. */
  permissionMode: string
}

export type Team = Solo & {
  /** Its key under teams in the YAML. */
  name: string
  stage: Stage
  /** One of the four the mod ships; any other is the project's own. */
  isBuiltin: boolean
  /** The built-in team whose instructions it works under: its own name for one of the four, the one a team of the project's extends, or none. */
  base: string
  /** One line: what the team is for, as the lead and the orchestrator read it. */
  description: string
  /** The fewest and the most agents of the team at work at once; a max of 0 turns the team off. */
  min: number
  max: number
  /** build: the paths the team owns, which no other team writes. */
  paths: string[]
  /** build: a command of the team's own that runs its tests, beside the project's; see Config.test. */
  test: { command: string; taskCommand: string }
  /** design, review: one agent per angle; none, and each agent reads with the team's instructions alone. */
  angles: Angle[]
  /** The only tools its agents may call; empty: every tool but the withheld ones. */
  tools: string[]
  /** Tools withheld from its agents, beside the ones its stage withholds. */
  disallowedTools: string[]
}

export type Config = {
  /** Rounds of feedback a task may get before the orchestrator must escalate. */
  maxRounds: number
  /** How long the orchestrator waits for one agent's report. */
  agentTimeoutMinutes: number
  boardRefreshSeconds: number
  test: {
    /** Run through sh -c from the project's root; empty: none is known. */
    command: string
    /** The same for one task, {paths} standing for its test files; optional. */
    taskCommand: string
    timeoutSeconds: number
  }
  /** Added to the design lead's brief. */
  leadPrompt: string
  orchestrator: Solo
  /** The four built-in teams, then the project's own in the file's order. */
  teams: Team[]
}

const SOLO: Solo = { model: '', effort: 'high', prompt: '', permissionMode: '' }

const TEAM = { ...SOLO, isBuiltin: true, paths: [], test: { command: '', taskCommand: '' }, angles: [], tools: [], disallowedTools: [] }

// A build team writes files, and an agent in the background may have nobody to
// ask: its edits are accepted unless the project says otherwise. The person
// has allowed the run itself, and the path guards hold each team to its files.
const BUILD_MODE = 'acceptEdits'

export const DEFAULT_CONFIG: Config = {
  maxRounds: 3,
  agentTimeoutMinutes: 60,
  boardRefreshSeconds: 3,
  test: { command: '', taskCommand: '', timeoutSeconds: 600 },
  leadPrompt: '',
  orchestrator: { ...SOLO },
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
      permissionMode: BUILD_MODE,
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
      permissionMode: BUILD_MODE,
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
      angles: [
        { name: 'spec', focus: 'Does the code do what the spec says, all of it and nothing else? List each departure.' },
        { name: 'correctness', focus: 'Bugs, unhandled errors and edge cases, races, unsafe input handling.' },
        { name: 'tests', focus: 'Do the tests check the behaviour the spec states, or only that the code runs? What is not covered?' },
      ],
    },
  ],
}

/** The agent type of a team: atelier:<this>. The built-in teams read in the singular. */
export const agentName = (team: Team): string =>
  ({ critics: 'critic', implementers: 'implementer', testers: 'tester', reviewers: 'reviewer' })[team.name] ?? team.name

/** The teams of a stage that are on. */
export const teamsAt = (config: Config, stage: Stage): Team[] =>
  config.teams.filter(team => team.stage === stage && team.max > 0)

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']
const STAGES = ['design', 'build', 'review']
const SOLO_KEYS = ['model', 'effort', 'prompt', 'permission_mode']
const TEAM_KEYS = [...SOLO_KEYS, 'stage', 'extends', 'description', 'min', 'max', 'paths', 'test', 'angles', 'tools', 'disallowed_tools']
const TAKEN = ['lead', 'orchestrator', 'critic', 'implementer', 'tester', 'reviewer']
const MOST_AGENTS = 8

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
export const parseConfig = (text: string): { config: Config; problems: string[] } => {
  const problems: string[] = []
  let root: unknown

  try {
    root = load(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)

    return { config: DEFAULT_CONFIG, problems: ['not valid YAML: ' + (message.split('\n')[0] ?? '')] }
  }

  if (root === null || root === undefined) {
    return { config: DEFAULT_CONFIG, problems }
  }

  if (!isFields(root)) {
    return { config: DEFAULT_CONFIG, problems: ['the file must hold a mapping at its top level'] }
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

    return {
      ...base,
      ...soloAt(fields, where, base),
      test: {
        command: textAt(own, 'command', where + '.test', base.test.command),
        taskCommand: textAt(own, 'task_command', where + '.test', base.test.taskCommand),
      },
      description: textAt(fields, 'description', where, base.description),
      min,
      max,
      paths: listAt(fields, 'paths', where, base.paths),
      angles: anglesAt(fields, where, base.angles),
      tools: listAt(fields, 'tools', where, base.tools),
      disallowedTools: listAt(fields, 'disallowed_tools', where, base.disallowedTools),
    }
  }

  for (const name of Object.keys(root)) {
    if (!['max_rounds', 'agent_timeout_minutes', 'test', 'board', 'lead', 'orchestrator', 'teams'].includes(name)) {
      problems.push(name + ' is not a key atelier knows')
    }
  }

  const base = DEFAULT_CONFIG
  const test = fieldsAt(root, 'test', 'test', ['command', 'task_command', 'timeout_seconds'])
  const board = fieldsAt(root, 'board', 'board', ['refresh_seconds'])
  const lead = fieldsAt(root, 'lead', 'lead', ['prompt'])
  const orchestrator = fieldsAt(root, 'orchestrator', 'orchestrator', SOLO_KEYS)
  const listed = fieldsAt(root, 'teams', 'teams')

  const teams = base.teams.map(team => {
    const where = 'teams.' + team.name
    const fields = fieldsAt(listed, team.name, where, TEAM_KEYS)

    if (fields.stage !== undefined && fields.stage !== team.stage) {
      problems.push(where + '.stage is ' + team.stage + ' and cannot be changed')
    }

    return teamAt(fields, where, team)
  })

  for (const name of Object.keys(listed)) {
    const where = 'teams.' + name

    if (base.teams.some(team => team.name === name)) {
      continue
    }

    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(name) || TAKEN.includes(name)) {
      problems.push(where + ': a team\'s name is lower-case letters, digits, - and _, and none of ' + TAKEN.join(', '))
      continue
    }

    const fields = fieldsAt(listed, name, where, TEAM_KEYS)
    const extended = textAt(fields, 'extends', where, '', base.teams.map(team => team.name))
    const parent = base.teams.find(team => team.name === extended)

    if (parent !== undefined) {
      // A built-in team's instructions and bounds under another name, with files of its own.
      if (fields.stage !== undefined && fields.stage !== parent.stage) {
        problems.push(where + '.stage is ' + parent.stage + ', as for ' + parent.name + ', and cannot be changed')
      }

      teams.push(teamAt(fields, where, { ...parent, isBuiltin: false, name, paths: [] }))
      continue
    }

    const stage = textAt(fields, 'stage', where, '', STAGES)
    const team = teamAt(fields, where, { ...TEAM, isBuiltin: false, base: '', name, stage: 'build', description: '', min: 0, max: 1, permissionMode: stage === 'build' ? BUILD_MODE : '' })

    if (stage === '' || team.prompt === '') {
      problems.push(where + ' is a team of your own: it needs a stage (' + STAGES.join(', ') + ') and a prompt, its instructions, or extends: one of ' + base.teams.map(item => item.name).join(', '))
      continue
    }

    teams.push({ ...team, stage: stage as Stage })
  }

  const config: Config = {
    maxRounds: numberAt(root, 'max_rounds', 'the file', base.maxRounds, 0, 20),
    agentTimeoutMinutes: numberAt(root, 'agent_timeout_minutes', 'the file', base.agentTimeoutMinutes, 1, 720),
    boardRefreshSeconds: numberAt(board, 'refresh_seconds', 'board', base.boardRefreshSeconds, 1, 600),
    test: {
      command: textAt(test, 'command', 'test', base.test.command),
      taskCommand: textAt(test, 'task_command', 'test', base.test.taskCommand),
      // $.process.run waits ten minutes at most.
      timeoutSeconds: numberAt(test, 'timeout_seconds', 'test', base.test.timeoutSeconds, 1, 600),
    },
    leadPrompt: textAt(lead, 'prompt', 'lead', base.leadPrompt),
    orchestrator: soloAt(orchestrator, 'orchestrator', base.orchestrator),
    teams,
  }

  return { config, problems }
}

const pad = (name: string): string => ' '.repeat(Math.max(1, 22 - name.length))

/** One team as the file spells it. JSON's spelling of a text or a list is YAML's too. */
const teamLines = (team: Team, note: string, first: readonly string[] = []): string[] => [
  '  ' + team.name + ':' + pad(team.name) + '# ' + team.stage + ': ' + note,
  ...first,
  '    min: ' + team.min,
  '    max: ' + team.max,
  '    model: ""',
  '    effort: ' + team.effort,
  ...(team.permissionMode === '' ? [] : ['    permission_mode: ' + team.permissionMode + '   # its file edits are not asked about; default asks']),
  ...(team.prompt === '' ? [] : ['    prompt: ' + JSON.stringify(team.prompt)]),
  ...(team.paths.length === 0 ? [] : ['    paths: ' + JSON.stringify(team.paths)]),
  ...(team.test.command === ''
    ? []
    : ['    test:', '      command: ' + JSON.stringify(team.test.command), ...(team.test.taskCommand === '' ? [] : ['      task_command: ' + JSON.stringify(team.test.taskCommand)])]),
  ...(team.angles.length === 0 ? [] : ['    angles:', ...team.angles.flatMap(angle => ['      - name: ' + angle.name, '        focus: ' + JSON.stringify(angle.focus)])]),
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
    '  # Run by the orchestrator through sh -c, from the project\'s root.',
    only === undefined || only.test === '' ? '  command: ""            # for example: npm test' : '  command: ' + JSON.stringify(only.test),
    '  # The same for one task; {paths} is replaced by its test files. Optional.',
    only === undefined || only.taskTest === '' ? '  task_command: ""       # for example: npx vitest run {paths}' : '  task_command: ' + JSON.stringify(only.taskTest),
    '  timeout_seconds: 600   # ten minutes at most',
    '',
    '# Rounds of feedback a task may get before the orchestrator must escalate.',
    'max_rounds: 3',
    '# How long the orchestrator waits for one agent\'s report.',
    'agent_timeout_minutes: 60',
    '',
    'board:',
    '  refresh_seconds: 3',
    '',
    '# The design lead is the main loop: its model and effort are the session\'s.',
    'lead:',
    '  prompt: ""             # added to its brief',
    '',
    'orchestrator:',
    '  model: ""              # an alias or a full id; empty is the session\'s subagent default',
    '  effort: high           # low, medium, high, xhigh, max',
    '  prompt: ""             # added to its instructions',
    '',
    '# A team works at one stage: design (called in by the lead on the spec),',
    '# build (dispatched by the orchestrator on the tasks) or review (once the',
    '# tests pass). For each team:',
    '#   min, max         the fewest and the most agents at once; max: 0 turns it off.',
    '#                    design: min is how many must have read a spec before a run starts.',
    '#                    review: a light review runs min agents, a full one max.',
    '#   model, effort    as for the orchestrator',
    '#   prompt           added to the team\'s instructions; for a team of your own, its instructions',
    '#   permission_mode  default, acceptEdits, plan, auto, dontAsk, bypassPermissions; "" is the session\'s.',
    '#                    A build team has acceptEdits unless set: its agents work in the background.',
    '#   paths            build: the globs the team owns, which no other team writes (all may read them).',
    '#                    A path several teams claim goes to the one declared last.',
    '#   test             build: command and task_command of the team\'s own, run beside the project\'s',
    '#   angles           design, review: one agent per angle (name, focus)',
    '#   tools, disallowed_tools   the only tools its agents may call, and tools withheld',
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
              { ...testers, name: toolchain.team, prompt: toolchain.notes, paths: toolchain.tests, test: { command: toolchain.test, taskCommand: toolchain.taskTest } },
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

/** The file of a project nothing was found in: every key at its default. */
export const TEMPLATE = template()
