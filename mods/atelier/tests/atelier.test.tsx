import { expect, mock, test } from 'claude-code/testing'

import type { On } from 'claude-code'

import { columnOf, renderBoard } from '../hooks/board'
import { DEFAULT_CONFIG, GLOBAL_TEMPLATE, portable, TEMPLATE, agentName, parseConfig, teamsAt, template } from '../hooks/config'
import { detect } from '../hooks/detect'
import { parseDiff } from '../hooks/diff'
import { globToRegExp, ownerOf, relativeTo } from '../hooks/globs'
import { sortReview } from '../hooks/prompts'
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
    messages: [] as { to: string; text: string }[],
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
  expect(config.orchestrator).toEqual({ model: 'opus', effort: 'xhigh', prompt: '', permissionMode: '' })
  expect([team('critics')?.min, team('critics')?.max]).toEqual([1, 2])
  // A key left out keeps its default.
  expect([team('implementers')?.min, team('implementers')?.max]).toEqual([1, 1])
  expect(team('reviewers')?.angles.map(angle => angle.name)).toEqual(['spec'])
  expect(team('docs')).toEqual({
    name: 'docs', stage: 'build', isBuiltin: false, description: 'Write the user documentation of each task.',
    prompt: 'Write the page of each task under docs/.', model: 'sonnet', effort: 'medium', permissionMode: 'acceptEdits',
    min: 0, max: 2, paths: ['docs/**'], angles: [], tools: [], disallowedTools: [], base: '', test: { command: '', taskCommand: '' },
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
  const mine = written.replace('max_rounds: 3', 'max_rounds: 5').replaceAll('effort: medium', 'effort: low').replace('    min: 1\n    max: 2\n', '    min: 1\n    max: 1\n')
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
  expect(config.test).toEqual({ command: 'pnpm exec vitest run', taskCommand: 'pnpm exec vitest run {paths}', timeoutSeconds: 600 })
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
  expect(rust?.test).toEqual({ command: 'cd backend && cargo test', taskCommand: '' })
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
    phase: 'build',
    maxRounds: 3,
    tasks: [TASK],
    workers: [],
    questions: [],
    log: [
      { at: 1000, text: 'run started with 1 task' },
      { at: 2000, text: 'testers-1 started on T1', detail: 'm1.md' },
    ],
    tests: null,
    reviews: [],
    base: 'a'.repeat(40),
  }
  const board = { run, design: [], focus: { ref: '#12', title: 'Retries' }, isEnabled: true, now: 5000, refreshSeconds: 3 }
  const html = renderBoard({ ...board, changes: null, messages: {} })

  expect(html.includes('Retry &lt;policy&gt;')).toBe(true)
  expect(html.includes('#12 Retries')).toBe(true)
  expect(html.includes('testers: pending')).toBe(true)
  expect(html.includes('location.reload()},3000')).toBe(true)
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
  expect(engine.registered.map(spec => spec.name)).toEqual(['orchestrator', 'critic', 'implementer', 'tester', 'reviewer', 'docs', 'security'])
  expect(engine.registered.find(spec => spec.name === 'docs')?.model).toBe('sonnet')
  expect(engine.registered.find(spec => spec.name === 'docs')?.effort).toBe('medium')
  expect(String(engine.registered.find(spec => spec.name === 'docs')?.prompt).includes('Write the page of each task under docs/.')).toBe(true)
  expect(engine.registered.find(spec => spec.name === 'orchestrator')?.effort).toBe('xhigh')
  expect(engine.registered.map(spec => spec.permissionMode)).toEqual([undefined, undefined, 'acceptEdits', 'acceptEdits', undefined, 'acceptEdits', undefined])

  const turnedOn = await $.command.run(command('on'))

  expect(turnedOn.text?.includes('atelier is on')).toBe(true)
  // The board is written from the first moment, and git never sees it.
  await engine.tick()
  expect(engine.files.get('.atelier/.gitignore')).toBe('runs/\n')
  expect(engine.files.get('.atelier/runs/board.html')?.includes('<title>atelier')).toBe(true)
  // The reply is the config in force and the tests; the teams and the run are /atelier status's.
  expect(turnedOn.text).toBe('atelier is on: the main loop is the design lead.\nConfig: .atelier/atelier.yml\nTests: npm test')
  expect((await $.command.run(command('status'))).text?.includes('docs (build, 0-2, sonnet, medium)')).toBe(true)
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

test('a run goes from dispatch to green tests to the reviews, each team on its own files', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': YAML, '.atelier/specs/retry.md': '# Retry\nretry(fn, times) calls fn again.' })

  engine.setDiff('a'.repeat(40), DIFF)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run(command('on'))

  // This project wants one critic on a spec before it is built.
  expect((await $.tool.run(START)).deny?.includes('at least 1 agent of the critics team')).toBe(true)
  await $.agent.spawn({ tool_use_id: 't1', prompt: 'Read the spec.', description: 'critic: contract', subagentType: 'atelier:critic', provider: { plugin: 'atelier', tier: 'user' }, parentModel: 'fable', background: false, fork: false } as never)

  // Still owed while the critic reads: its report is what counts.
  expect((await $.tool.run(START)).deny?.includes('at least 1 agent of the critics team')).toBe(true)
  expect((await $.agent.report(report(engine.agent('critic: contract')?.agentId ?? '', 'atelier:critic', 'The contract is exact.'))).text).toBe('The contract is exact.')

  const starting = $.tool.run(START)

  await engine.tick()

  const started = await starting

  expect(String(started.result ?? started.deny).includes('started on 2 tasks')).toBe(true)
  // The lead is not to sit on the run: what needs it comes as a message.
  expect(String(started.result).includes('then end your turn')).toBe(true)
  expect(engine.waits).toEqual([])
  expect(engine.agent('orchestrator')?.type).toBe('atelier:orchestrator')
  expect(engine.files.get('.atelier/.gitignore')).toBe('runs/\n')

  const orchestrator = engine.agent('orchestrator')?.agentId ?? ''

  // Only the orchestrator drives the run.
  expect((await $.tool.call(call('dispatch'))).deny?.includes('Only the orchestrator')).toBe(true)

  const dispatched = $.tool.call(call('dispatch', {}, orchestrator))

  await engine.tick()

  // One agent per team at this project's max of 1, docs on the one task that names it.
  const implementer = engine.agent('implementers-1')
  const tester = engine.agent('testers-1')
  const writer = engine.agent('docs-1')

  expect([implementer?.type, tester?.type, writer?.type]).toEqual(['atelier:implementer', 'atelier:tester', 'atelier:docs'])
  expect(implementer?.description.includes('on T1, T2')).toBe(true)
  expect(writer?.description.includes('on T1 (')).toBe(true)
  // Each agent is given its own files of the task, and the spec.
  expect(implementer?.prompt.includes('Your files: src/retry.ts')).toBe(true)
  expect(implementer?.prompt.includes('tests/retry.test.ts')).toBe(false)
  expect(tester?.prompt.includes('calls fn again')).toBe(true)

  const [impl, test_, docs] = [implementer?.agentId ?? '', tester?.agentId ?? '', writer?.agentId ?? '']

  // Each team writes its own files alone, and none the run's records.
  expect((await $.tool.call(call('Write', { file_path: 'tests/retry.test.ts', content: 'x' }, impl))).deny?.includes('belongs to the testers')).toBe(true)
  expect((await $.tool.call(call('Edit', { file_path: '/proj/src/retry.ts', old_string: 'a', new_string: 'b' }, docs))).deny?.includes('belongs to the implementers')).toBe(true)
  expect((await $.tool.call(call('Write', { file_path: 'docs/retry.md', content: 'x' }, impl))).deny?.includes('belongs to the docs')).toBe(true)
  expect((await $.tool.call(call('Write', { file_path: '.atelier/runs/board.html', content: 'x' }, test_))).deny?.includes('records')).toBe(true)
  expect((await $.tool.call(call('Write', { file_path: 'src/retry.ts', content: 'x' }, impl))).deny).toBe(undefined)
  expect((await $.tool.call(call('Write', { file_path: 'tests/retry.test.ts', content: 'x' }))).deny).toBe(undefined)
  // Reading is open to all: the teams are kept apart by what they can say.
  expect((await $.tool.call(call('Read', { file_path: 'src/retry.ts' }, test_))).deny).toBe(undefined)
  expect((await $.tool.call(call('Grep', { pattern: 'retry', path: 'tests' }, impl))).deny).toBe(undefined)

  // And no agent of a run messages anyone.
  expect(await $.session.send({ to: impl, text: 'what does retry return?', origin: { kind: 'model' }, agentId: test_ } as never)).toEqual({
    isDelivered: false,
    reason: 'atelier: agents of a run do not message each other. Put what you have to say in your report.',
  })

  // Their reports go to the orchestrator's call, not to the main conversation.
  expect(await $.agent.report(report(impl, 'atelier:implementer', 'wrote src/retry.ts'))).toEqual({ consumed: 'atelier hands this report to the orchestrator of the run' })
  await $.agent.report(report(test_, 'atelier:tester', 'wrote the tests'))
  await $.agent.report(report(docs, 'atelier:docs', 'wrote docs/retry.md'))

  const reports = String((await dispatched).result)

  // A tool that waits on its agents does so beside a process: the engine
  // gives a hook ten seconds of its own, and a wait on a promise spends them.
  expect(engine.waits.includes('sleep 20')).toBe(true)

  expect(reports.includes('implementers-1 (T1, T2): completed\nwrote src/retry.ts')).toBe(true)
  expect(reports.includes('testers-1 (T1, T2): completed')).toBe(true)
  expect(reports.includes('docs-1 (T1): completed')).toBe(true)

  // Red tests: one round of feedback wakes the implementer under its own id.
  engine.setExit(1)
  expect(String((await $.tool.call(call('run_tests', {}, orchestrator))).result).includes('Exit code: 1')).toBe(true)
  expect(engine.commands.at(-1)).toBe('sh -c npm test')

  const fed = $.tool.call(call('feedback', { items: [{ team: 'implementers', task_ids: ['T1'], message: 'retry(fn, 2) called fn once.' }] }, orchestrator))

  await engine.tick()
  expect(engine.messages.at(-1)?.text.includes('retry(fn, 2) called fn once.')).toBe(true)
  await $.agent.report(report(impl, 'atelier:implementer', 'fixed the loop'))
  expect(String((await fed).result).includes('fixed the loop')).toBe(true)

  // The task has had its one round: the next must be a question.
  expect((await $.tool.call(call('feedback', { items: [{ team: 'testers', task_ids: ['T1'], message: 'again' }] }, orchestrator))).deny?.includes('Escalate')).toBe(true)

  const asked = $.tool.call(call('escalate', { question: 'Does times count the first call?' }, orchestrator))

  await engine.tick()
  expect(engine.prompts.at(-1)?.includes('(q1)')).toBe(true)
  await $.tool.call(call('answer', { question_id: 'q1', answer: 'No: times is the retries.' }))
  expect((await asked).result).toBe('Answer to q1: No: times is the retries.')

  // Green tests settle the tasks, and the review starts: a light one runs each team at its min.
  engine.setExit(0)
  await $.tool.call(call('run_tests', {}, orchestrator))
  expect(String((await $.tool.call(call('status'))).result).includes('T1 Retry policy: passing')).toBe(true)

  const reviewing = $.tool.call(call('review', { summary: 'One round on T1.', depth: 'light' }, orchestrator))

  await engine.tick()
  expect(engine.agent('reviewers:spec')).toBe(undefined)

  const reviewer = engine.agent('atelier security')

  expect(reviewer?.type).toBe('atelier:security')
  expect(reviewer?.prompt.includes('One round on T1.')).toBe(true)

  // The review call waits on the reviewers. A report that asks for no quick
  // fix is the lead's whole, in one message of the mod's.
  expect((await $.agent.report(report(reviewer?.agentId ?? '', 'atelier:security', 'No injection found.'))).consumed).toBe('atelier hands the reviews to the design lead in one message')
  expect(String((await reviewing).result).includes('1 reviewer read the result and asked for no quick fix')).toBe(true)
  await engine.tick()
  expect(engine.prompts.at(-1)?.includes('## security (completed)\n\nNo injection found.')).toBe(true)

  // The orchestrator's own report goes to the lead as the engine sends it.
  expect((await $.agent.report(report(orchestrator, 'atelier:orchestrator', 'Built in one round.'))).text).toBe('Built in one round.')

  await engine.tick()

  const board = engine.files.get('.atelier/runs/board.html') ?? ''

  expect(board.includes('Retry policy')).toBe(true)
  expect(board.includes('docs: reported')).toBe(true)
  expect(board.includes('step done">done')).toBe(true)
  // What the run changed since it started, each file with the team that owns it.
  expect(board.includes('2 files changed since the run started')).toBe(true)
  expect(board.includes('<code>src/retry.ts</code><span class="chip">implementers</span>')).toBe(true)
  expect(board.includes('<code>tests/old.test.ts</code><span class="chip">testers</span>')).toBe(true)
  // The log opens on what each agent was given, and on what it reported.
  expect(board.includes('implementers-1 started on T1, T2</summary><pre># Instructions')).toBe(true)
  expect(board.includes('Your files: src/retry.ts')).toBe(true)
  expect(board.includes('implementers-1 reported</summary><pre># Report of implementers-1\n\nfixed the loop')).toBe(true)
  expect(board.includes('retry(fn, 2) called fn once.')).toBe(true)
  expect([...engine.files.keys()].filter(name => name.includes('/messages/')).length > 6).toBe(true)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const rows = (await ui.findAll({ type: 'Text' })).map(row => row.text).join('\n')

  expect(rows.includes('2/2 green')).toBe(true)
  expect(rows.includes('✓ done')).toBe(true)
  await ui.unmount()
})

test('a review is read by its two headings, and one that is not sorted is the lead\'s whole', () => {
  expect(sortReview('## Quick fixes\n- a\n\n## For the design lead\n- b')).toEqual({ quick: '- a', lead: '- b' })
  // The headings are known under another level, in bold, in the singular; a part with nothing in it is empty.
  expect(sortReview('Intro.\n\n### **Quick Fix**:\nNone.\n\n## For the lead\n- b\n### detail\nmore')).toEqual({ quick: '', lead: 'Intro.\n\n- b\n### detail\nmore' })
  expect(sortReview('No injection found.')).toEqual({ quick: '', lead: 'No injection found.' })
})

test('the reviewers sort what they find: the quick fixes go back to the orchestrator, the rest to the lead', async ($, on) => {
  const engine = world(on, {
    '.atelier/atelier.yml': 'test: { command: npm test }\nmax_rounds: 1\nteams: { implementers: { max: 1 }, testers: { max: 1 }, reviewers: { max: 2 } }',
    '.atelier/specs/retry.md': '# Retry',
  })
  const toLead = () => engine.prompts.filter(prompt => prompt.includes('is built and its tests pass'))
  const feedback = (message: string) => call('feedback', { items: [{ team: 'implementers', task_ids: ['T1'], message }] }, orchestrator)

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run(command('on'))

  const starting = $.tool.run({ ...(START as object), tasks: [{ id: 'T1', title: 'Retry policy', contract: 'retry(fn, times)', paths: { implementers: ['src/retry.ts'], testers: ['tests/retry.test.ts'] } }] } as never)

  await engine.tick()
  await starting

  const orchestrator = engine.agent('orchestrator')?.agentId ?? ''
  const dispatched = $.tool.call(call('dispatch', {}, orchestrator))

  await engine.tick()

  const impl = engine.agent('implementers-1')?.agentId ?? ''

  await $.agent.report(report(impl, 'atelier:implementer', 'wrote src/retry.ts'))
  await $.agent.report(report(engine.agent('testers-1')?.agentId ?? '', 'atelier:tester', 'wrote the tests'))
  await dispatched

  // The build spends the one round the task has.
  const fed = $.tool.call(feedback('retry(fn, 2) called fn once.'))

  await engine.tick()
  await $.agent.report(report(impl, 'atelier:implementer', 'fixed the loop'))
  await fed
  await $.tool.call(call('run_tests', {}, orchestrator))

  const reviewing = $.tool.call(call('review', { summary: 'One round on T1.' }, orchestrator))

  await engine.tick()

  const [spec, correctness] = [engine.agent('reviewers:spec'), engine.agent('reviewers:correctness')]

  expect([spec?.type, correctness?.type]).toEqual(['atelier:reviewer', 'atelier:reviewer'])
  // Each reviewer is told the two headings its report is read by.
  expect([...engine.files.values()].some(text => text.includes('# Instructions') && text.includes('## Quick fixes\nWhat goes straight back to the orchestrator') && text.includes('## For the design lead\n'))).toBe(true)

  await $.agent.report(
    report(spec?.agentId ?? '', 'atelier:reviewer', ['## Quick fixes', '- src/retry.ts:12 leaves a console.log behind.', '', '## For the design lead', '- The spec does not say whether times counts the first call.'].join('\n')),
  )
  await engine.tick()
  // Nothing goes anywhere while a reviewer still reads.
  expect(toLead()).toEqual([])
  expect((await $.agent.report(report(correctness?.agentId ?? '', 'atelier:reviewer', '## Quick fixes\nNone.\n\n## For the design lead\nNone.'))).consumed).toBe('atelier hands the reviews to the design lead in one message')

  // The review call returns the quick fixes, and those alone.
  const asked = String((await reviewing).result)

  expect(asked.includes('### reviewers:spec\n\n- src/retry.ts:12 leaves a console.log behind.')).toBe(true)
  expect(asked.includes('times counts the first call')).toBe(false)
  expect(asked.includes('reviewers:correctness')).toBe(false)

  // The lead hears nothing while the orchestrator has them made.
  await engine.tick()
  expect(toLead()).toEqual([])
  expect(String((await $.tool.call(call('status'))).result).includes('): review,')).toBe(true)

  // The review gives the task one round more, and no second one.
  const fixing = $.tool.call(feedback('Remove the console.log at src/retry.ts:12.'))

  await engine.tick()
  expect(engine.messages.at(-1)?.text.includes('Remove the console.log at src/retry.ts:12.')).toBe(true)
  await $.agent.report(report(impl, 'atelier:implementer', 'removed it'))
  expect(String((await fixing).result).includes('removed it')).toBe(true)
  expect((await $.tool.call(feedback('again'))).deny?.includes('Leave what is left to fix there to the design lead')).toBe(true)
  await $.tool.call(call('run_tests', {}, orchestrator))

  // The orchestrator's report on the quick fixes goes to the lead with the reviews, in the one message.
  expect((await $.agent.report(report(orchestrator, 'atelier:orchestrator', 'The console.log is gone; the tests pass.'))).consumed).toBe('atelier hands this report to the design lead with the reviews')
  await engine.tick()
  expect(toLead().length).toBe(1)

  const message = toLead()[0] ?? ''

  expect(message.includes('## reviewers:spec (completed)\n\n- The spec does not say whether times counts the first call.')).toBe(true)
  expect(message.includes('## reviewers:correctness (completed)\n\nNothing for the design lead.')).toBe(true)
  expect(message.includes('## Quick fixes sent to the orchestrator\n\n### reviewers:spec\n\n- src/retry.ts:12 leaves a console.log behind.')).toBe(true)
  expect(message.includes('## The orchestrator\'s report\n\nThe console.log is gone; the tests pass.')).toBe(true)
  expect(String((await $.tool.call(call('status'))).result).includes('): done,')).toBe(true)
  expect([...engine.files.entries()].some(([name, text]) => name.endsWith('/review.md') && text.includes('## Quick fixes sent to the orchestrator'))).toBe(true)
})

test('the orchestrator sets how many agents a team gets, within its bounds', async ($, on) => {
  const engine = world(on, { '.atelier/specs/retry.md': '# Retry' })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run(command('on'))

  // The defaults ask for no critic, and give each build team 1 to 2 agents.
  const starting = $.tool.run({ ...(START as object), tasks: [1, 2, 3].map(n => ({ id: 'T' + n, title: 'Task ' + n, contract: 'c' })) } as never)

  await engine.tick()
  await starting

  const orchestrator = engine.agent('orchestrator')?.agentId ?? ''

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
  expect((await $.tool.call(call('dispatch', { team: 'docs' }, orchestrator))).deny?.includes('team: all, implementers, testers.')).toBe(true)
})

test('/atelier stop frees the orchestrator and init leaves an existing file alone', async ($, on) => {
  const engine = world(on, { '.atelier/atelier.yml': 'teams: { testers: { max: 1 } }', '.atelier/specs/retry.md': '# Retry' })

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run(command('on'))

  const starting = $.tool.run(START)

  await engine.tick()
  // docs is no team of this project: the task that names it is refused.
  expect((await starting).deny?.includes('"docs", which is no build team of this project')).toBe(true)

  const again = $.tool.run({ ...(START as object), tasks: [{ title: 'Retry policy', contract: 'retry(fn, times)' }] } as never)

  await engine.tick()
  await again

  const orchestrator = engine.agent('orchestrator')?.agentId ?? ''
  const dispatched = $.tool.call(call('dispatch', { team: 'testers' }, orchestrator))

  await engine.tick()
  expect((await $.command.run(command('stop'))).text?.includes('is stopped')).toBe(true)
  expect(String((await dispatched).result).includes('testers-1 (T1): stopped')).toBe(true)
  expect((await $.tool.call(call('run_tests', {}, orchestrator))).deny?.includes('stopped by the person')).toBe(true)

  expect((await $.command.run(command('init'))).text?.includes('already there')).toBe(true)
  expect(engine.files.get('.atelier/atelier.yml')).toBe('teams: { testers: { max: 1 } }')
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
  expect(engine.registered.map(spec => spec.name)).toEqual(['orchestrator', 'critic', 'implementer', 'tester', 'reviewer'])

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

  await engine.tick()
  expect(String((await starting).result).includes('Tests: cd web && npm test ; cd backend && cargo test')).toBe(true)

  const orchestrator = engine.agent('orchestrator')?.agentId ?? ''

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

  // The suite is every toolchain's command; one task's tests are its own toolchain's.
  engine.setExit(1)

  const whole = String((await $.tool.call(call('run_tests', {}, orchestrator))).result)

  expect(engine.commands.slice(-2)).toEqual(['sh -c cd web && npm test', 'sh -c cd backend && cargo test'])
  expect(whole.includes('Command: cd web && npm test\nExit code: 1')).toBe(true)
  engine.setExit(0)
  expect(String((await $.tool.call(call('run_tests', { task_id: 'T1' }, orchestrator))).result).startsWith('T1 is marked green.')).toBe(true)
  expect(engine.commands.at(-1)).toBe('sh -c cd backend && cargo test')
  expect(engine.commands.length).toBe(3)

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
