import { expect, mock, test } from 'claude-code/testing'

import type { On } from 'claude-code'

import { columnOf, renderBoard } from '../hooks/board'
import { DEFAULT_CONFIG, TEMPLATE, agentName, parseConfig, teamsAt, template } from '../hooks/config'
import { detect } from '../hooks/detect'
import { globToRegExp, ownerOf, relativeTo } from '../hooks/globs'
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
      if (name.startsWith(prefix)) {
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
    state.commands.push(e.argv.join(' '))

    return { value: { exitCode: state.exitCode, stdout: 'suite output', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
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

  const run: Run = { id: 'r1', specPath: 'spec.md', startedAt: 0, phase: 'build', maxRounds: 3, tasks: [TASK], workers: [], questions: [], log: [], tests: null, reviews: [] }
  const html = renderBoard({ run, design: [], focus: { ref: '#12', title: 'Retries' }, isEnabled: true, now: 5000, refreshSeconds: 3 })

  expect(html.includes('Retry &lt;policy&gt;')).toBe(true)
  expect(html.includes('#12 Retries')).toBe(true)
  expect(html.includes('testers: pending')).toBe(true)
  expect(html.includes('location.reload()},3000')).toBe(true)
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
  expect(turnedOn.text?.includes('docs (build, 0-2, sonnet, medium)')).toBe(true)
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
  expect(String((await reviewing).result).includes('1 reviewer started')).toBe(true)
  expect(engine.agent('reviewers:spec')).toBe(undefined)

  const reviewer = engine.agent('atelier security')

  expect(reviewer?.type).toBe('atelier:security')
  expect(reviewer?.prompt.includes('One round on T1.')).toBe(true)

  // The reviewers' reports reach the lead in one message of the mod's.
  expect((await $.agent.report(report(reviewer?.agentId ?? '', 'atelier:security', 'No injection found.'))).consumed).toBe('atelier hands the reviews to the design lead in one message')
  await engine.tick()
  expect(engine.prompts.at(-1)?.includes('## security (completed)\n\nNo injection found.')).toBe(true)

  // The orchestrator's own report goes to the lead as the engine sends it.
  expect((await $.agent.report(report(orchestrator, 'atelier:orchestrator', 'Built in one round.'))).text).toBe('Built in one round.')

  const board = engine.files.get('.atelier/runs/board.html') ?? ''

  expect(board.includes('Retry policy')).toBe(true)
  expect(board.includes('docs: reported')).toBe(true)
  expect(board.includes('step done">done')).toBe(true)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const rows = (await ui.findAll({ type: 'Text' })).map(row => row.text).join('\n')

  expect(rows.includes('2/2 green')).toBe(true)
  expect(rows.includes('✓ done')).toBe(true)
  await ui.unmount()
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

  void $.tool.call(call('dispatch', { team: 'testers', agents: 9 }, orchestrator))
  await engine.tick()
  expect(engine.spawned.filter(agent => agent.type === 'atelier:tester').map(agent => agent.description.replace(/ \(.*/, ''))).toEqual(['atelier testers-1 on T1, T3', 'atelier testers-2 on T2'])

  void $.tool.call(call('dispatch', { team: 'implementers', agents: 0 }, orchestrator))
  await engine.tick()
  expect(engine.spawned.filter(agent => agent.type === 'atelier:implementer').map(agent => agent.description.replace(/ \(.*/, ''))).toEqual(['atelier implementers-1 on T1, T2, T3'])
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
  expect((await $.command.run(command('init'))).text?.includes('Found here: JavaScript, jest, npm under web/ (web/package.json); Rust, cargo under backend/ (backend/Cargo.toml).')).toBe(true)

  const written = engine.files.get('.atelier/atelier.yml') ?? ''

  expect(written.includes('  testers-rust:')).toBe(true)
  expect(written.includes('    extends: testers')).toBe(true)
  expect(written.includes('      command: "cd backend && cargo test"')).toBe(true)
  expect(parseConfig(written).problems).toEqual([])
})
