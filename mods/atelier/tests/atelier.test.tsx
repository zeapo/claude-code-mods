import { expect, mock, test } from 'claude-code/testing'

import type { On } from 'claude-code'

import { columnOf, renderBoard } from '../hooks/board'
import { DEFAULT_CONFIG, GLOBAL_TEMPLATE, portable, TEMPLATE, agentName, parseConfig, runStagesOf, teamsAt, template } from '../hooks/config'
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

type Spawn = { agentId: string; type: string; description: string; prompt: string }

// A hook hears a path resolved from the folder the test runs in: the name it
// has in the project is the longest known one it ends with.
const endOf = (path: string, known: Iterable<string>): string | undefined =>
  [...known].filter(name => path === name || path.endsWith('/' + name)).sort((a, b) => b.length - a.length)[0]

/** The engine beneath the mod: a file system in memory, agents that start, a shell that passes. */
const world = (on: On, files: Record<string, string> = {}) => {
  const state = {
    clock: mock.clock(on),
    files: new Map(Object.entries(files)),
    registered: [] as Record<string, unknown>[],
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
  }

  const inProject = (path: string): string =>
    path.includes('.atelier/') ? path.slice(path.indexOf('.atelier/')) : endOf(path, state.files.keys()) ?? path
  const folders = (): Set<string> =>
    new Set([...state.files.keys()].flatMap(name => name.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'))))

  on('fs.list', (_, e) => {
    const folder = endOf(e.path.replace(/\/+$/, ''), folders())
    const prefix = folder === undefined ? '' : folder + '/'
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
  on('tool.register', (_, e) => ({ value: { tool: 'mcp__atelier__' + e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/proj' }))
  // The person's home, where their own configs are, and the mod's store, which sessions share.
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('store.get', (_, e) => ({ value: state.stored.get(e.key) }))
  on('store.set', (_, e) => {
    state.stored.set(e.key, e.value)

    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    state.stored.delete(e.key)

    return { value: undefined }
  })
  on('fs.read', (_, e) => {
    const found = state.files.get(inProject(e.path))

    if (found === undefined) {
      throw new Error('read failed: ENOENT')
    }

    return { value: found }
  })
  on('fs.write', (_, e) => {
    const isThere = state.files.has(inProject(e.path))

    if (e.ifVersion === 0 && isThere) {
      return { value: { isSet: false, version: 1 } }
    }

    state.files.set(inProject(e.path), e.text)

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

    // What a tool waits beside while its agents work: over at once here, where no time passes.
    if (e.argv[0] === 'sleep') {
      state.waits.push(e.argv.join(' '))

      return done(0, '')
    }

    // What names the repository, whichever worktree this is.
    if (e.argv[0] === 'git' && e.argv[1] === 'rev-parse') {
      return done(0, '/proj/.git\n')
    }

    // The snapshot of the working tree: no repository unless the test names a tree.
    if (String(e.argv[2]).includes('git write-tree')) {
      if (state.tree !== '' && e.argv[5] !== '') {
        state.files.set(inProject(String(e.argv[6])), state.diff)
      }

      return done(state.tree === '' ? 3 : 0, state.tree)
    }

    state.commands.push(e.argv.join(' '))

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

/** A start call of the lead's on the spec, with tasks or without. */
const starting = (tasks?: unknown[]) => ({ tool: 'mcp__atelier__start', spec_path: '.atelier/specs/retry.md', ...(tasks === undefined ? {} : { tasks }) }) as never

const SESSION = { cwd: '/proj', surface: 'terminal', isInteractive: true } as const

/** The run as the mod last wrote it beside the board. */
const runOf = (engine: { files: Map<string, string> }): Run =>
  JSON.parse([...engine.files].findLast(([name]) => name.endsWith('/state.json'))?.[1] ?? 'null') as Run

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
  }
  const board = { run, design: [], focus: { ref: '#12', title: 'Retries' }, isEnabled: true, now: 5000, refreshSeconds: 3 }
  const html = renderBoard({ ...board, changes: null, messages: {} })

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
    changes: { at: 4000, isCut: false, files: parseDiff(DIFF).map(file => ({ ...file, owner: file.path.startsWith('src/') ? 'implementers' : null, taskIds: ['T1'] })) },
    messages: { 'm1.md': '# Message\n\nWrite the <tests> of T1.' },
  })

  // The log's entry opens on what the agent was given.
  expect(full.includes('<details id="m:m1.md"><summary>')).toBe(true)
  expect(full.includes('Write the &lt;tests&gt; of T1.')).toBe(true)
  // Each file the run changed, with whose it is, its counts and its lines.
  expect(full.includes('2 files changed since the run started')).toBe(true)
  expect(full.includes('<details class="file" id="f:src/retry.ts">')).toBe(true)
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
  expect(engine.files.get('.atelier/.gitignore')).toBe('runs/\n')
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

  expect(engine.prompts.at(-1)?.startsWith('Run ' + next + ' waits on your answer to q1.')).toBe(true)
  expect((await $.tool.call(call('answer', { question_id: 'q1', answer: 'stop, it can wait' }))).result).toBe('Recorded: the run stops, and its last message follows.')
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
  // A second run waits for this one.
  expect((await $.tool.run(starting(TASKS))).deny?.startsWith('Run ' + id + ' is still under way, at build.')).toBe(true)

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
  void $.tool.call(call('dispatch', { team: 'implementers', agents: 0 }, orchestrator))
  await engine.tick()
  expect(engine.spawned.filter(agent => agent.type === 'atelier:implementer').map(agent => agent.description.replace(/ \(.*/, '')).at(-1)).toBe('atelier implementers-3 on T1, T2, T3')
  expect((await $.tool.call(call('dispatch', { team: 'docs' }, orchestrator))).deny?.includes('teams of your stage: all, implementers, testers.')).toBe(true)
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

  void $.tool.call(call('dispatch', {}, orchestrator))
  await engine.tick()
  expect(engine.agent('testers-rust-1')?.type).toBe('atelier:testers-rust')
  expect(engine.agent('testers-rust-1')?.description.includes('on T1 (')).toBe(true)
  expect(engine.agent('testers-node-1')?.description.includes('on T2 (')).toBe(true)
  expect(engine.agent('implementers-1')?.description.includes('on T1 (')).toBe(true)

  // A test beside the code is its testers', whatever the implementers' globs say.
  const implementer = engine.agent('implementers-1')?.agentId ?? ''

  expect((await $.tool.call(call('Write', { file_path: 'web/src/button.test.js', content: 'x' }, implementer))).deny?.includes('belongs to the testers-node')).toBe(true)
  expect((await $.tool.call(call('Write', { file_path: 'backend/tests/retry.rs', content: 'x' }, implementer))).deny?.includes('belongs to the testers-rust')).toBe(true)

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
