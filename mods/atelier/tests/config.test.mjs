// The config format of atelier: the stages, the teams' rules, the template and
// the file kept outside a project. Run with node --test mods/atelier/tests/config.test.mjs:
// config.ts is read with its types stripped, as the workflow editor reads it.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { dump } from '../hooks/vendor/js-yaml.mjs'

import { DEFAULT_CONFIG, GLOBAL_TEMPLATE, JUNK, TEMPLATE, leadStageOf, parseConfig, portable, runStagesOf, teamsAt, template, writes } from '../hooks/config.ts'

const read = (text, base) => parseConfig(text, base)
const stagesOf = (text, base) => read(text, base).config.stages
const stageOf = (text, name) => stagesOf(text).find(stage => stage.name === name)
const teamOf = (config, name) => config.teams.find(team => team.name === name)
const names = stages => stages.map(stage => stage.name)
const ORCHESTRATOR = { model: 'opus', effort: 'medium', prompt: '', permissionMode: '', skills: [] }

/** What the file holds after a list that is refused: the base's stages, and the problem. */
const refuses = (text, problem, base = DEFAULT_CONFIG) => {
  const { config, problems } = read(text, base)

  assert.ok(problems.includes(problem), 'wanted: ' + problem + '\ngot: ' + problems.join(' | '))
  assert.deepEqual(config.stages, base.stages)
}

test('the four built-in stages, and the pipeline when the file names none', () => {
  assert.deepEqual(DEFAULT_CONFIG.stages, [
    { name: 'design', isBuiltin: true, description: 'with you, before the run', mode: 'lead', orchestrator: null, run: '', sendsBack: null, decisions: null },
    { name: 'build', isBuiltin: true, description: 'task by task', mode: 'orchestrated', orchestrator: ORCHESTRATOR, run: '', sendsBack: null, decisions: null },
    { name: 'tests', isBuiltin: true, description: 'the test command', mode: 'command', orchestrator: null, run: '', sendsBack: { to: 'build', rounds: 3, then: 'ask' }, decisions: null },
    { name: 'review', isBuiltin: true, description: 'once the tests pass', mode: 'parallel', orchestrator: null, run: '', sendsBack: { to: 'build', rounds: 1, then: 'continue' }, decisions: 'end' },
  ])
  // Nothing of the kinds is left.
  assert.doesNotMatch(JSON.stringify(DEFAULT_CONFIG), /"kind"|"retries"|taskCommand/)
  assert.deepEqual(read('').config, DEFAULT_CONFIG)
  assert.deepEqual(read('stages: [design, build, tests, review]\n'), { config: DEFAULT_CONFIG, problems: [] })
})

test('the file of today, max_rounds: 3 alone, has no problem and the default pipeline', () => {
  assert.deepEqual(read('max_rounds: 3\n', DEFAULT_CONFIG), { config: DEFAULT_CONFIG, problems: [] })
})

test('a name alone, each key, and false on a built-in', () => {
  const text = [
    'orchestrator: { model: sonnet, effort: high, prompt: Be brief. }',
    'stages:',
    '  - design',
    '  - name: build',
    '    description: one task at a time',
    '    orchestrator: { effort: max }',
    '  - name: tests',
    '    run: make check',
    '    sends_back: { to: build, rounds: 2, then: stop }',
    '  - name: review',
    '    sends_back: false',
    '    decisions: false',
    '  - name: qa',
    '    description: Run the app and try the main paths.',
    '    orchestrator: true',
    '    sends_back: { to: build }',
    '    decisions: now',
  ].join('\n')
  const { config, problems } = read(text)

  assert.deepEqual(problems, [])
  assert.deepEqual(config.stages, [
    DEFAULT_CONFIG.stages[0],
    { name: 'build', isBuiltin: true, description: 'one task at a time', mode: 'orchestrated', orchestrator: { model: 'sonnet', effort: 'max', prompt: 'Be brief.', permissionMode: '', skills: [] }, run: '', sendsBack: null, decisions: null },
    { name: 'tests', isBuiltin: true, description: 'the test command', mode: 'command', orchestrator: null, run: 'make check', sendsBack: { to: 'build', rounds: 2, then: 'stop' }, decisions: null },
    { name: 'review', isBuiltin: true, description: 'once the tests pass', mode: 'parallel', orchestrator: null, run: '', sendsBack: null, decisions: null },
    { name: 'qa', isBuiltin: false, description: 'Run the app and try the main paths.', mode: 'orchestrated', orchestrator: { model: 'sonnet', effort: 'high', prompt: 'Be brief.', permissionMode: '', skills: [] }, run: '', sendsBack: { to: 'build', rounds: 1, then: 'continue' }, decisions: 'now' },
  ])

  // orchestrator: false on build leaves its teams to work at once; lead on design is what it has.
  assert.equal(stageOf('stages: [{ name: design, orchestrator: lead }, { name: build, orchestrator: false }]\n', 'build').mode, 'parallel')
  assert.equal(stageOf('stages: [{ name: design, orchestrator: lead }, build]\n', 'design').mode, 'lead')
  // What a built-in's sends_back leaves out is its usual one's.
  assert.deepEqual(stageOf('stages: [design, build, tests, { name: review, sends_back: { rounds: 2 } }]\n', 'review').sendsBack, { to: 'build', rounds: 2, then: 'continue' })
  assert.deepEqual(stageOf('stages: [build, { name: tests, sends_back: { then: continue } }]\n', 'tests').sendsBack, { to: 'build', rounds: 3, then: 'continue' })
  // A stage of one's own that declares nothing only hands over.
  assert.deepEqual(stageOf('stages: [design, { name: qa }]\n', 'qa'), { name: 'qa', isBuiltin: false, description: '', mode: 'parallel', orchestrator: null, run: '', sendsBack: null, decisions: null })
  // "tests" is a stage's name now.
  assert.deepEqual(read('stages: [{ name: tests, description: the suite }]\n').problems, [])
})

test('design alone, any order, two orchestrated stages, a command of one\'s own', () => {
  const alone = read('stages: [design]\n')

  assert.deepEqual(alone.problems, [])
  assert.deepEqual(names(alone.config.stages), ['design'])
  assert.deepEqual(runStagesOf(alone.config), [])

  // review before build: its usual sends_back has nobody before it, and is dropped without a problem.
  const order = read('stages: [design, review, build, tests]\n')

  assert.deepEqual(order.problems, [])
  assert.deepEqual(names(order.config.stages), ['design', 'review', 'build', 'tests'])
  assert.equal(order.config.stages[1].sendsBack, null)
  assert.deepEqual(order.config.stages[3].sendsBack, { to: 'build', rounds: 3, then: 'ask' })
  assert.equal(stageOf('stages: [design, review]\n', 'review').sendsBack, null)
  assert.equal(stageOf('stages: [tests]\n', 'tests').sendsBack, null)
  // No design at all, and review first.
  assert.deepEqual(read('stages: [review, build]\n').problems, [])

  const two = read(
    [
      'stages:',
      '  - design',
      '  - name: plan',
      '    orchestrator: { model: haiku }',
      '  - build',
      '  - name: lint',
      '    run: npm run lint',
      '    sends_back: { to: build, rounds: 5, then: ask }',
      '  - tests',
      '  - name: docs',
      '    orchestrator: true',
      'teams:',
      '  planners: { stage: plan, prompt: Split the spec. }',
      '  writers: { stage: docs, prompt: Write the docs., paths: ["docs/**"] }',
    ].join('\n'),
  )

  assert.deepEqual(two.problems, [])
  assert.deepEqual(
    two.config.stages.filter(stage => stage.mode === 'orchestrated').map(stage => [stage.name, stage.orchestrator.model]),
    [['plan', 'haiku'], ['build', 'opus'], ['docs', 'opus']],
  )
  assert.deepEqual(two.config.stages[3], { name: 'lint', isBuiltin: false, description: '', mode: 'command', orchestrator: null, run: 'npm run lint', sendsBack: { to: 'build', rounds: 5, then: 'ask' }, decisions: null })
  // The pipeline a run goes through: after the lead's, each with a team on or a command.
  assert.deepEqual(names(runStagesOf(two.config)), ['plan', 'build', 'lint', 'tests', 'docs'])
})

test('each refusal names the rule, and the base\'s stages stay', () => {
  refuses('stages: []\n', 'stages must hold one stage at least: design alone is a workflow')
  refuses('stages: [design, build, build]\n', 'stages names build twice')
  refuses('stages: [build, design]\n', 'stages: design comes first, before the run')
  refuses('stages: [design, { description: x }]\n', 'stages holds an entry with no name')
  refuses('stages: [design, 3]\n', 'stages holds an entry with no name')
  refuses('stages: [design, { name: Big }]\n', 'stages.Big: a stage\'s name is lower-case letters, digits, - and _, and none of orchestrator, lead')
  refuses('stages: [design, { name: lead }]\n', 'stages.lead: a stage\'s name is lower-case letters, digits, - and _, and none of orchestrator, lead')
  refuses('stages: [design, { name: orchestrator }]\n', 'stages.orchestrator: a stage\'s name is lower-case letters, digits, - and _, and none of orchestrator, lead')
  refuses('stages: [design, qa]\n', 'stages.qa: a name alone is one of design, build, tests, review; a stage of your own is a mapping (- name: qa)')
  refuses('stages: [design, { name: qa, orchestrator: lead }]\n', 'stages.qa.orchestrator: lead is the design stage\'s alone, the lead being your own session')
  refuses('stages: [{ name: design, orchestrator: true }]\n', 'stages.design is the lead\'s, your own session: it has neither an orchestrator nor a command')
  refuses('stages: [{ name: design, orchestrator: false }]\n', 'stages.design is the lead\'s, your own session: it has neither an orchestrator nor a command')
  refuses('stages: [{ name: design, run: make }]\n', 'stages.design is the lead\'s, your own session: it has neither an orchestrator nor a command')
  refuses('stages: [design, { name: lint, run: make lint, orchestrator: true }]\n', 'stages.lint: orchestrator and run together; a stage with run is a command, with no agent')
  refuses('stages: [design, build, { name: tests, orchestrator: true }]\n', 'stages.tests: orchestrator and run together; a stage with run is a command, with no agent')
  // build keeps its orchestrator unless the entry takes it away.
  refuses('stages: [design, { name: build, run: make }]\n', 'stages.build: orchestrator and run together; a stage with run is a command, with no agent')
  refuses('stages: [design, { name: lint, run: "" }]\n', 'stages.lint is a command and needs one: run: the command, through sh -c from the project\'s root')
  refuses('stages: [design, build, { name: review, run: "  " }]\n', 'stages.review is a command and needs one: run: the command, through sh -c from the project\'s root')
  // A command has no team, and reviewers are on at review.
  refuses('stages: [design, build, { name: review, run: make lint }]\n', 'stages.review is a command, where no team works, and reviewers would: turn it off with max: 0')
  refuses('stages: [design, { name: build, orchestrator: false, run: make }]\n', 'stages.build is a command, where no team works, and implementers, testers would: turn them off with max: 0')
  refuses('stages: [design, { name: qa, sends_back: { to: build } }, build]\n', 'stages.qa.sends_back.to: build is not a stage placed before qa')
  refuses('stages: [design, { name: qa, sends_back: { to: qa } }]\n', 'stages.qa.sends_back.to: qa is not a stage placed before qa')
  refuses('stages: [design, build, { name: qa, sends_back: { to: nowhere } }]\n', 'stages.qa.sends_back.to: nowhere is not a stage placed before qa')
  refuses('stages: [design, { name: qa, sends_back: { to: design } }]\n', 'stages.qa.sends_back.to: design is the lead\'s; a stage sends back to a stage of the run')
  refuses('stages: [design, build, { name: qa, sends_back: { rounds: 2 } }]\n', 'stages.qa.sends_back.to is needed: the name of a stage placed before qa')
  // A sends_back the file writes itself to a built-in that is not before is a problem; the usual one is dropped.
  refuses('stages: [design, { name: review, sends_back: { to: build } }, build]\n', 'stages.review.sends_back.to: build is not a stage placed before review')
  refuses('stages: [design, review, { name: x, sends_back: { to: y } }]\n', 'stages.x.sends_back.to: y is not a stage placed before x')

  // The stages stay as the base has them, a global file's base included.
  const base = read('stages: [design, build, tests]\n').config

  refuses('stages: [design, design]\n', 'stages names design twice', base)
  assert.equal(read('stages: build\n').problems[0], 'stages must be a list, in the order a run goes through them')
})

test('a value of the wrong kind is a problem and keeps the usual one; kind and retries are keys no more', () => {
  const { config, problems } = read(
    [
      'stages:',
      '  - design',
      '  - build',
      '  - name: tests',
      '    kind: check',
      '    retries: 2',
      '    sends_back: { to: build, rounds: 9, then: maybe, when: always }',
      '  - name: review',
      '    orchestrator: yes please',
      '    decisions: later',
      '    run: 3',
      '  - name: qa',
      '    sends_back: back',
      '    orchestrator: { model: haiku, permission_mode: plan }',
    ].join('\n'),
  )

  assert.deepEqual(problems, [
    'stages.tests.kind is not a key atelier knows',
    'stages.tests.retries is not a key atelier knows',
    'stages.tests.sends_back.when is not a key atelier knows',
    'stages.tests.sends_back.then must be one of continue, stop, ask',
    'stages.tests.sends_back.rounds must be a whole number from 1 to 5',
    'stages.review.orchestrator must be true, false, lead, or a mapping (model, effort, prompt, skills)',
    'stages.review.run must be a text',
    'stages.review.decisions must be end, now or false',
    'stages.qa.orchestrator.permission_mode is not a key atelier knows',
    'stages.qa.sends_back must be a mapping (to, rounds, then), or false',
  ])
  assert.deepEqual(names(config.stages), ['design', 'build', 'tests', 'review', 'qa'])
  assert.deepEqual(config.stages[2].sendsBack, { to: 'build', rounds: 3, then: 'ask' })
  assert.equal(config.stages[3].mode, 'parallel')
  assert.equal(config.stages[3].decisions, 'end')
  assert.deepEqual(config.stages[4].orchestrator, { ...ORCHESTRATOR, model: 'haiku' })
})

test('max_rounds is the default rounds of the built-in tests stage', () => {
  const five = read('max_rounds: 5\n')

  assert.deepEqual(five.problems, [])
  assert.equal(five.config.maxRounds, 5)
  assert.deepEqual(five.config.stages[2].sendsBack, { to: 'build', rounds: 5, then: 'ask' })
  assert.deepEqual(stageOf('max_rounds: 2\nstages: [design, build, tests]\n', 'tests').sendsBack.rounds, 2)
  // Its own rounds go over it.
  assert.equal(stageOf('max_rounds: 2\nstages: [build, { name: tests, sends_back: { to: build, rounds: 4 } }]\n', 'tests').sendsBack.rounds, 4)
  // A stage of one's own keeps 1.
  assert.equal(stageOf('max_rounds: 4\nstages: [build, { name: qa, sends_back: { to: build } }]\n', 'qa').sendsBack.rounds, 1)

  for (const wrong of ['0', '6', '2.5', 'three']) {
    const { config, problems } = read('max_rounds: ' + wrong + '\n')

    assert.deepEqual(problems, ['the file.max_rounds must be a whole number from 1 to 5'], wrong)
    assert.deepEqual(config, DEFAULT_CONFIG)
  }

  // A global file over a project's config: the tests stage that followed the
  // project's max_rounds follows the file's, and the build's orchestrator the file's orchestrator.
  const project = read('max_rounds: 2\norchestrator: { effort: high }\n').config
  const over = read('max_rounds: 4\norchestrator: { model: sonnet }\n', project).config

  assert.deepEqual(over.stages[2].sendsBack, { to: 'build', rounds: 4, then: 'ask' })
  assert.deepEqual(over.stages[1].orchestrator, { model: 'sonnet', effort: 'high', prompt: '', permissionMode: '', skills: [] })
  // What the project set on its own stays.
  const own = read('stages: [build, { name: tests, sends_back: { to: build, rounds: 5 } }, { name: plan, orchestrator: { model: haiku } }]\n').config
  const kept = read('max_rounds: 1\norchestrator: { model: sonnet }\n', own).config

  assert.equal(kept.stages[1].sendsBack.rounds, 5)
  assert.equal(kept.stages[2].orchestrator.model, 'haiku')
  assert.equal(kept.stages[0].orchestrator.model, 'sonnet')
})

test('test.task_command is no longer used: a problem, and nothing fails', () => {
  const { config, problems } = read('test:\n  command: npm test\n  task_command: npx vitest run {paths}\nteams:\n  testers:\n    test:\n      command: make t\n      task_command: make t {paths}\n')

  assert.deepEqual(problems, [
    'teams.testers.test.task_command is no longer used: the tests stage runs the whole suite',
    'test.task_command is no longer used: the tests stage runs the whole suite',
  ])
  assert.deepEqual(config.test, { command: 'npm test', timeoutSeconds: 600 })
  assert.deepEqual(teamOf(config, 'testers').test, { command: 'make t' })
  // An empty one, as the earlier template wrote it, says nothing.
  assert.deepEqual(read('test:\n  task_command: ""\n').problems, [])
})

test('the teams: any stage but a command, writing by their paths, extends at any stage', () => {
  const { config, problems } = read(
    [
      'stages:',
      '  - design',
      '  - name: plan',
      '  - build',
      '  - tests',
      '  - name: lint',
      '    run: make lint',
      '  - review',
      'teams:',
      '  docs: { stage: review, prompt: Read the docs., paths: ["docs/**"] }',
      '  notes: { stage: plan, prompt: Take notes. }',
      '  strict: { stage: plan, prompt: Be strict., paths: ["x/**"], permission_mode: default }',
      '  linters: { stage: lint, prompt: Lint. }',
      '  suite: { stage: tests, prompt: Test. }',
      '  readers: { extends: reviewers, stage: plan }',
      '  ghosts: { extends: testers, stage: lint }',
      '  writers: { extends: implementers, stage: review, paths: ["src/x/**"] }',
      '  more: { extends: implementers }',
      '  lost: { stage: nowhere, prompt: x }',
      '  bare: { stage: plan }',
    ].join('\n'),
  )

  assert.deepEqual(problems, [
    'teams.linters.stage: lint is a command, where no team works',
    'teams.suite.stage: tests is a command, where no team works',
    'teams.ghosts.stage: lint is a command, where no team works',
    'teams.lost: nowhere is not one of the stages (design, plan, build, tests, lint, review)',
    'teams.bare is a team of your own: it needs a stage (design, plan, build, review) and a prompt, its instructions, or extends: one of critics, implementers, testers, reviewers',
  ])
  assert.deepEqual(
    config.teams.map(team => [team.name, team.stage, writes(team), team.permissionMode]),
    [
      ['critics', 'design', false, ''],
      ['implementers', 'build', true, 'acceptEdits'],
      ['testers', 'build', true, 'acceptEdits'],
      ['reviewers', 'review', false, ''],
      ['docs', 'review', true, 'acceptEdits'],
      ['notes', 'plan', false, ''],
      ['strict', 'plan', true, 'default'],
      ['readers', 'plan', false, ''],
      ['writers', 'review', true, 'acceptEdits'],
      // With no paths of its own it writes where its parent does.
      ['more', 'build', true, 'acceptEdits'],
    ],
  )
  assert.equal(teamOf(config, 'readers').base, 'reviewers')
  assert.deepEqual(teamOf(config, 'readers').angles, teamOf(DEFAULT_CONFIG, 'reviewers').angles)
  assert.deepEqual(teamsAt(config, 'plan').map(team => team.name), ['notes', 'strict', 'readers'])
  assert.deepEqual(teamsAt(config, 'lint'), [])
  assert.deepEqual(names(runStagesOf(config)), ['plan', 'build', 'tests', 'lint', 'review'])

  // A built-in team that loses its paths reads; one that keeps its mode set says so.
  const bare = read('teams:\n  implementers: { paths: [] }\n  testers: { paths: [], permission_mode: acceptEdits }\n').config

  assert.equal(teamOf(bare, 'implementers').permissionMode, '')
  assert.equal(writes(teamOf(bare, 'implementers')), false)
  assert.equal(teamOf(bare, 'testers').permissionMode, 'acceptEdits')
  // A built-in team's stage is not the file's to change.
  assert.ok(read('teams:\n  reviewers: { stage: build }\n').problems.includes('teams.reviewers.stage is review and cannot be changed'))
  // A command where a team is off is fine.
  assert.deepEqual(read('stages: [design, build, { name: review, run: make lint }]\nteams: { reviewers: { max: 0 } }\n').problems, [])
})

test('an orchestrator\'s skills: none by default, a stage\'s list over the config\'s, what is wrong, and the YAML read back', () => {
  assert.deepEqual(DEFAULT_CONFIG.orchestrator.skills, [])
  assert.deepEqual(DEFAULT_CONFIG.stages.find(stage => stage.name === 'build').orchestrator.skills, [])
  // The template says it, and reads as the defaults.
  assert.match(TEMPLATE, /\n  skills: \[\] +# loaded before it starts/)

  const text = [
    'orchestrator: { skills: [my-plugin:plan, " code-review "] }',
    'stages:',
    '  - design',
    '  - build',
    '  - name: qa',
    '    orchestrator: { skills: [qa:explore] }',
    '  - name: docs',
    '    orchestrator: { model: haiku }',
    '  - name: lint',
    '    orchestrator: { skills: [] }',
    'teams:',
    '  checkers: { stage: qa, prompt: Check it. }',
    '  writers: { stage: docs, prompt: Write it. }',
    '  linters: { stage: lint, prompt: Lint it. }',
  ].join('\n')
  const { config, problems } = read(text)

  assert.deepEqual(problems, [])
  assert.deepEqual(config.orchestrator.skills, ['my-plugin:plan', 'code-review'])
  assert.deepEqual(
    config.stages.filter(stage => stage.mode === 'orchestrated').map(stage => [stage.name, stage.orchestrator.skills]),
    [['build', ['my-plugin:plan', 'code-review']], ['qa', ['qa:explore']], ['docs', ['my-plugin:plan', 'code-review']], ['lint', []]],
  )
  // A team's skills are its own: the orchestrator's are not handed to it.
  assert.deepEqual(teamOf(config, 'implementers').skills, [])

  // A value of the wrong kind is a problem and keeps the usual one.
  const wrong = read('orchestrator: { skills: tdd }\nstages: [design, { name: build, orchestrator: { skills: [1, 2] } }]\n')

  assert.deepEqual(wrong.problems, ['orchestrator.skills must be a list of texts', 'stages.build.orchestrator.skills must be a list of texts'])
  assert.deepEqual(wrong.config.orchestrator.skills, [])
  assert.deepEqual(wrong.config.stages[1].orchestrator.skills, [])

  // A global file's orchestrator skills reach the stage that followed the project's, not one that set its own.
  const over = read('orchestrator: { skills: [mine] }\n', config).config

  assert.deepEqual(over.stages.filter(stage => stage.mode === 'orchestrated').map(stage => stage.orchestrator.skills), [['mine'], ['qa:explore'], ['mine'], []])

  // The stages written out read back the same, each stage's own list with them.
  const kept = portable(config)

  assert.match(kept, /\n      skills: \["qa:explore"\]/)
  assert.match(kept, /\n      skills: \[\]/)
  assert.deepEqual(read(kept + 'orchestrator: { skills: [my-plugin:plan, code-review] }\n').config.stages, config.stages)
})

test('a team\'s skills and claude_md: their defaults, what is wrong, what is handed down, and the YAML read back', () => {
  for (const team of DEFAULT_CONFIG.teams) {
    assert.deepEqual([team.name, team.skills, team.claudeMd], [team.name, [], true])
  }

  const text = [
    'teams:',
    '  testers: { skills: [my-plugin:tdd, " code-review "], claude_md: false }',
    '  reviewers: { claude_md: true }',
    '  qa: { extends: reviewers, stage: review, skills: [qa:explore] }',
  ].join('\n')
  const { config, problems } = read(text)

  assert.deepEqual(problems, [])
  assert.deepEqual(
    config.teams.map(team => [team.name, team.skills, team.claudeMd]),
    [
      ['critics', [], true],
      ['implementers', [], true],
      ['testers', ['my-plugin:tdd', 'code-review'], false],
      ['reviewers', [], true],
      // It extends the built-in reviewers, not what the file says of them.
      ['qa', ['qa:explore'], true],
    ],
  )

  // A value of the wrong kind is a problem and keeps the usual one.
  const wrong = read('teams:\n  testers: { claude_md: "no", skills: tdd }\n  critics: { claude_md: 0 }\n')

  assert.deepEqual(wrong.problems, ['teams.critics.claude_md must be true or false', 'teams.testers.skills must be a list of texts', 'teams.testers.claude_md must be true or false'])
  assert.deepEqual([teamOf(wrong.config, 'testers').skills, teamOf(wrong.config, 'testers').claudeMd, teamOf(wrong.config, 'critics').claudeMd], [[], true, true])

  // What a global file says of testers goes to each toolchain's tester team.
  const toolchain = kind => ({ kind, root: kind, manifest: kind + '/package.json', label: kind, team: 'testers-' + kind, test: 'make test', taskTest: '', sources: [kind + '/src/**'], tests: [kind + '/test/**'], notes: '' })
  const project = read(template([toolchain('web'), toolchain('core')])).config
  const mine = read('teams:\n  testers: { skills: [my-plugin:tdd], claude_md: false }\n', project)

  assert.deepEqual(mine.problems, [])
  assert.deepEqual(
    mine.config.teams.filter(team => team.base === 'testers').map(team => [team.name, team.skills, team.claudeMd]),
    [
      ['testers', [], true],
      ['testers-web', ['my-plugin:tdd'], false],
      ['testers-core', ['my-plugin:tdd'], false],
    ],
  )

  // Written as the workflow editor writes the file, they read back the same.
  const again = read(dump({ teams: { testers: { skills: config.teams[2].skills, claude_md: config.teams[2].claudeMd } } }))

  assert.deepEqual(again.problems, [])
  assert.deepEqual(teamOf(again.config, 'testers'), teamOf(config, 'testers'))
  assert.match(TEMPLATE, /#   skills .*\n#   claude_md /)
})

test('the stages a run goes through, and the lead\'s', () => {
  assert.deepEqual(names(runStagesOf(DEFAULT_CONFIG)), ['build', 'tests', 'review'])
  assert.equal(leadStageOf(DEFAULT_CONFIG.stages).name, 'design')

  const off = read('stages: [build, tests, review, { name: qa }, { name: plan, orchestrator: true }]\nteams: { reviewers: { max: 0 } }\n').config

  // review, qa and plan have no team on: passed over. tests is a command.
  assert.deepEqual(names(runStagesOf(off)), ['build', 'tests'])
  assert.equal(leadStageOf(off.stages), null)
  // A run's own stages, against the config's teams.
  assert.deepEqual(names(runStagesOf(DEFAULT_CONFIG, DEFAULT_CONFIG.stages.slice(0, 2))), ['build'])
})

test('the template writes and documents the new format, and reads back as the defaults', () => {
  assert.deepEqual(read(TEMPLATE), { config: DEFAULT_CONFIG, problems: [] })
  assert.match(TEMPLATE, /\nstages:\n {2}- design\n {2}- build\n {2}- tests\n {2}- review\n/)
  assert.doesNotMatch(TEMPLATE, /^max_rounds|task_command|retries|kind/m)
  assert.match(TEMPLATE, /sends_back/)
  assert.match(TEMPLATE, /decisions/)
  assert.doesNotMatch(GLOBAL_TEMPLATE, /max_rounds/)
  assert.deepEqual(read(GLOBAL_TEMPLATE), { config: DEFAULT_CONFIG, problems: [] })

  const toolchain = (kind, root) => ({
    kind,
    root,
    manifest: root + '/package.json',
    label: kind,
    team: 'testers-' + kind,
    test: 'cd ' + root + ' && make test',
    taskTest: 'make test {paths}',
    sources: [root + '/src/**'],
    tests: [root + '/test/**'],
    notes: 'Use make.',
  })
  const two = read(template([toolchain('node', 'web'), toolchain('rust', 'core')]))

  assert.deepEqual(two.problems, [])
  assert.deepEqual(
    two.config.teams.filter(team => !team.isBuiltin).map(team => [team.name, team.stage, team.test, team.permissionMode]),
    [
      ['testers-node', 'build', { command: 'cd web && make test' }, 'acceptEdits'],
      ['testers-rust', 'build', { command: 'cd core && make test' }, 'acceptEdits'],
    ],
  )

  const one = template([toolchain('node', '')])

  assert.doesNotMatch(one, /task_command/)
  assert.deepEqual(read(one).problems, [])
})

test('portable writes every key a stage has apart from its default, and reads back the same', () => {
  const cases = [
    'max_rounds: 5\n',
    'max_rounds: 2\nstages: [design, build, tests]\n',
    'stages: [design, build, tests, { name: review, sends_back: false, decisions: false }]\n',
    'stages: [design, { name: build, orchestrator: false }, { name: tests, run: make check }, review]\n',
    'stages: [design]\n',
    'stages: [review, build, tests]\n',
    'stages: [design, { name: build, description: one by one, orchestrator: { model: haiku, effort: high, prompt: Short. } }, { name: tests, sends_back: { to: build, rounds: 1, then: stop } }, { name: review, decisions: now }]\n',
    'orchestrator: { effort: high }\nstages: [design, build, { name: plan, orchestrator: true, description: "a plan: of sorts" }, { name: lint, run: "npm run lint -- --max-warnings=0", sends_back: { to: plan, rounds: 2, then: ask } }, review]\nteams: { reviewers: { max: 0 } }\n',
    'stages: [design, build, { name: "null", description: odd }, { name: "true", sends_back: { to: "null" } }]\n',
  ]

  for (const text of cases) {
    const first = read(text)

    assert.deepEqual(first.problems, [], text)

    const kept = portable(first.config)

    assert.notEqual(kept, null, text)

    const again = read(kept)

    assert.deepEqual(again.problems, [], kept)
    assert.deepEqual(again.config, first.config, kept)
  }

  const off = portable(read('stages: [design, build, tests, { name: review, sends_back: false, decisions: false }]\n').config)

  assert.match(off, /\nstages:\n {2}- design\n {2}- build\n {2}- tests\n {2}- name: review\n {4}sends_back: false\n {4}decisions: false\n/)
  // max_rounds alone: the tests stage follows it, and the list is not written.
  assert.doesNotMatch(portable(read('max_rounds: 5\n').config), /\nstages:/)
  assert.equal(portable(DEFAULT_CONFIG), null)
})

test('max_runs: 3 by default, 1 to 8, a global laid over a project, in the template, and kept by portable', () => {
  assert.equal(DEFAULT_CONFIG.maxRuns, 3)
  assert.equal(read('max_runs: 1\n').config.maxRuns, 1)
  assert.equal(read('max_runs: 8\n').config.maxRuns, 8)

  for (const wrong of ['0', '9', '2.5', 'many']) {
    const { config, problems } = read('max_runs: ' + wrong + '\n')

    assert.equal(config.maxRuns, 3, wrong)
    assert.deepEqual(problems, ['the file.max_runs must be a whole number from 1 to 8'], wrong)
  }

  // A global file that leaves it out keeps the project's; one that sets it wins.
  const project = read('max_runs: 2\n').config

  assert.equal(read('max_rounds: 1\n', project).config.maxRuns, 2)
  assert.equal(read('max_runs: 6\n', project).config.maxRuns, 6)
  assert.match(TEMPLATE, /\n# How many runs may be under way at once in this session, 1 to 8: each works\n# in a layer of its own\. A run in the session's folder, outside git, goes alone\.\nmax_runs: 3\n/)
  assert.match(portable(read('max_runs: 5\n').config), /\n\nmax_runs: 5\n$/)
  assert.equal(read(portable(read('max_runs: 5\n').config)).config.maxRuns, 5)
})

test('worktree: the defaults, every key, what is wrong, a global laid over a project, and the YAML read back', () => {
  assert.deepEqual(DEFAULT_CONFIG.worktree, { enabled: true, dir: '.atelier/worktrees', branch: 'atelier/{name}', create: '', setup: '', teardown: '', timeoutSeconds: 600, ignore: [] })
  assert.deepEqual(read('max_rounds: 3\n').config.worktree, DEFAULT_CONFIG.worktree)

  const create = 'wt switch --create "$ATELIER_BRANCH" --base "$ATELIER_BASE" --no-cd --yes'
  const every = read(dump({ worktree: { enabled: false, dir: '../trees', branch: 'wip/{name}', create, setup: 'npm ci', teardown: 'make clean', timeout_seconds: 90, ignore: ['*.log', 'coverage/'] } }))

  assert.deepEqual(every.problems, [])
  assert.deepEqual(every.config.worktree, { enabled: false, dir: '../trees', branch: 'wip/{name}', create, setup: 'npm ci', teardown: 'make clean', timeoutSeconds: 90, ignore: ['*.log', 'coverage/'] })

  // A value of the wrong kind is a problem, and keeps the usual one.
  const wrong = read('worktree: { enabled: yes, dir: "", branch: shared, setup: 3, timeout_seconds: 900, prune: true, ignore: "*.log" }\n')

  // An empty folder, or one branch for every layer, is refused too: the usual one stays.
  assert.deepEqual(wrong.config.worktree, DEFAULT_CONFIG.worktree)
  assert.ok(wrong.problems.some(problem => problem.startsWith('worktree.enabled')), wrong.problems.join('; '))
  assert.ok(wrong.problems.some(problem => problem.startsWith('worktree.setup')), wrong.problems.join('; '))
  assert.ok(wrong.problems.some(problem => problem.startsWith('worktree.timeout_seconds')), wrong.problems.join('; '))
  assert.ok(wrong.problems.some(problem => problem.includes('prune')), wrong.problems.join('; '))
  assert.ok(wrong.problems.includes('worktree.ignore must be a list of texts'), wrong.problems.join('; '))
  assert.ok(wrong.problems.includes('worktree.dir must name a folder'))
  assert.ok(wrong.problems.includes('worktree.branch must hold {name}, the layer\'s name: each layer has a branch of its own'))
  assert.deepEqual(read('worktree: [a]\n').config.worktree, DEFAULT_CONFIG.worktree)
  assert.notDeepEqual(read('worktree: [a]\n').problems, [])

  // A global config sets what it names, and the rest is the project's.
  const project = read('worktree: { setup: make deps, timeout_seconds: 120, ignore: [coverage/] }\n').config
  const laid = read('worktree: { create: ' + JSON.stringify(create) + ' }\n', project)

  assert.deepEqual(laid.problems, [])
  assert.deepEqual(laid.config.worktree, { ...DEFAULT_CONFIG.worktree, create, setup: 'make deps', timeoutSeconds: 120, ignore: ['coverage/'] })
})

test('worktree.ignore: gitignore patterns beside the built-in junk, one line each and no comment', () => {
  // The built-in list: caches, virtualenvs, dependencies, editor and merge leftovers; no build output.
  for (const pattern of ['__pycache__/', '*.py[cod]', '.pytest_cache/', '.mypy_cache/', '.ruff_cache/', '.tox/', '.venv/', 'node_modules/', '.DS_Store', 'Thumbs.db', '*.swp', '*~', '*.orig', '*.rej']) {
    assert.ok(JUNK.includes(pattern), pattern)
  }

  for (const output of ['dist/', 'build/', 'target/']) {
    assert.ok(!JUNK.includes(output), output)
  }

  // Trimmed, the empty ones dropped, the order kept.
  const read1 = read('worktree:\n  ignore: [" *.log ", "", "!keep.log", "coverage/"]\n')

  assert.deepEqual(read1.problems, [])
  assert.deepEqual(read1.config.worktree.ignore, ['*.log', '!keep.log', 'coverage/'])

  // A comment, or a pattern over two lines, is left out and named; the rest is kept.
  const bad = read(dump({ worktree: { ignore: ['# mine', 'a\nb', '*.tmp'] } }))

  assert.deepEqual(bad.config.worktree.ignore, ['*.tmp'])
  assert.deepEqual(bad.problems, ['worktree.ignore holds one gitignore pattern per item, on one line and not a comment: "# mine", "a\\nb" left out'])

  // Not a list: a problem, and the base's list stays.
  assert.deepEqual(read('worktree: { ignore: { a: 1 } }\n').config.worktree.ignore, [])
  assert.deepEqual(read('worktree: { ignore: [1, 2] }\n').problems, ['worktree.ignore must be a list of texts'])
})

test('worktree: the template documents each key and the Worktrunk example, and portable keeps what differs', () => {
  for (const key of ['enabled: true', 'dir: .atelier/worktrees', 'branch: "atelier/{name}"', 'create: ""', 'setup: ""', 'teardown: ""', 'timeout_seconds: 600', 'ignore: []']) {
    assert.match(TEMPLATE, new RegExp('\\n {2}' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[ \\n]'), key)
  }

  for (const name of ['ATELIER_LAYER', 'ATELIER_BRANCH', 'ATELIER_BASE', 'ATELIER_WORKTREE', 'ATELIER_RUN', 'ATELIER_ROOT']) {
    assert.ok(TEMPLATE.includes(name), name)
  }

  assert.ok(TEMPLATE.includes('# create: wt switch --create "$ATELIER_BRANCH" --base "$ATELIER_BASE" --no-cd --yes'))
  assert.ok(GLOBAL_TEMPLATE.includes('#   create: wt switch --create "$ATELIER_BRANCH" --base "$ATELIER_BASE" --no-cd --yes'))

  const cases = [
    'worktree: { enabled: false }\n',
    'worktree: { create: "wt switch --create \\"$ATELIER_BRANCH\\" --base \\"$ATELIER_BASE\\" --no-cd --yes", setup: "npm ci && cp ../.env .", teardown: "rm -rf node_modules # gone" }\n',
    'worktree: { dir: "../trees: of the project", branch: "wip/{name}", timeout_seconds: 30 }\n',
    'worktree: { ignore: ["*.log", "coverage/", "a: b", "!keep.log"] }\n',
  ]

  for (const text of cases) {
    const first = read(text)

    assert.deepEqual(first.problems, [], text)

    const kept = portable(first.config)

    assert.match(kept, /\nworktree:\n/)

    const again = read(kept)

    assert.deepEqual(again.problems, [], kept)
    assert.deepEqual(again.config, first.config, kept)
  }

  // Only the keys that differ are written.
  assert.match(portable(read('worktree: { enabled: false, dir: .atelier/worktrees }\n').config), /\nworktree:\n {2}enabled: false\n(?! {2}dir)/)
  assert.match(portable(read('worktree: { ignore: ["*.log"] }\n').config), /\nworktree:\n {2}ignore: \["\*\.log"\]\n/)
  assert.equal(portable(read('worktree: { ignore: [] }\n').config), null)
})
