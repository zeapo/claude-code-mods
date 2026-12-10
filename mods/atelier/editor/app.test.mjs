// The pure parts of the workflow editor's page (app.js): raw get/set/unset,
// merge, team and stage operations, graph layout and edges.
// Run with: node --test mods/atelier/editor
import test from 'node:test'
import assert from 'node:assert/strict'
import * as A from './app.js'
import { DEFAULT_CONFIG, parseConfig } from '../hooks/config.ts'
import { dump, load } from '../hooks/vendor/js-yaml.mjs'

test('get/set/has', () => {
  const raw = { a: 1 }
  const out = A.setIn(raw, ['teams', 'docs', 'test', 'command'], 'x')
  assert.deepEqual(raw, { a: 1 })
  assert.deepEqual(out, { a: 1, teams: { docs: { test: { command: 'x' } } } })
  assert.equal(A.hasIn(out, ['teams', 'docs', 'test']), true)
  assert.equal(A.hasIn(out, ['teams', 'nope']), false)
  assert.equal(A.getIn(out, ['teams', 'docs', 'test', 'command']), 'x')
  assert.deepEqual(A.setIn({ teams: 'bad' }, ['teams', 'x'], 1), { teams: { x: 1 } })
  assert.deepEqual(Object.keys(A.setIn({ a: 1, b: 2 }, ['a'], 3)), ['a', 'b'])
})

test('unset prunes empty parents, keeps own team entries', () => {
  const raw = { max_rounds: 2, teams: { reviewers: { model: 'x' } } }
  assert.deepEqual(A.unsetIn(raw, ['teams', 'reviewers', 'model']), { max_rounds: 2 })
  assert.deepEqual(A.unsetIn(raw, ['teams', 'reviewers', 'model'], 2), { max_rounds: 2, teams: { reviewers: {} } })
  assert.equal(A.unsetIn(raw, ['nope']), raw)
  assert.deepEqual(raw, { max_rounds: 2, teams: { reviewers: { model: 'x' } } })
  assert.deepEqual(A.unsetIn({ test: { command: 'a', task_command: 'b' } }, ['test', 'command']), { test: { task_command: 'b' } })
})

test('merge: maps key by key, anything else replaces', () => {
  const dst = { max_rounds: 3, teams: { implementers: { paths: ['src/**'], model: 'opus' } }, lead: { prompt: 'a' } }
  const src = { max_rounds: 2, teams: { implementers: { model: 'sonnet', paths: ['x/**'] }, docs: { stage: 'build' } } }
  const out = A.mergeRaw(dst, src)
  assert.deepEqual(out, { max_rounds: 2, teams: { implementers: { paths: ['x/**'], model: 'sonnet' }, docs: { stage: 'build' } }, lead: { prompt: 'a' } })
  out.teams.docs.stage = 'review'
  assert.equal(src.teams.docs.stage, 'build')
})

test('team names', () => {
  assert.match(A.teamNameProblem('', []), /needs a name/)
  assert.match(A.teamNameProblem('Docs', []), /lower-case/)
  assert.match(A.teamNameProblem('critic', []), /atelier/)
  assert.match(A.teamNameProblem('docs', ['docs']), /already/)
  assert.equal(A.teamNameProblem('docs-2', ['docs']), '')
  assert.match(A.configNameProblem('a b', []), /letters/)
  assert.match(A.configNameProblem('frugal', ['frugal']), /already/)
  assert.equal(A.configNameProblem('my.cfg_1', []), '')
})

test('team operations', () => {
  let raw = { max_rounds: 1, teams: { a: { stage: 'build' }, b: { extends: 'testers' } }, lead: {} }
  raw = A.addOwnTeam(raw, 'docs', 'design')
  assert.deepEqual(raw.teams.docs, { stage: 'design', description: '', prompt: '' })
  raw = A.addExtendingTeam(raw, 'more', 'reviewers')
  assert.deepEqual(raw.teams.more, { extends: 'reviewers' })
  raw = A.renameTeam(raw, 'a', 'z')
  assert.deepEqual(Object.keys(raw.teams), ['z', 'b', 'docs', 'more'])
  assert.deepEqual(Object.keys(raw), ['max_rounds', 'teams', 'lead'])
  raw = A.setIn(raw, ['teams', 'z', 'paths'], ['x'])
  // its paths stay: they, not the stage, say whether it writes
  raw = A.setTeamStage(raw, 'z', 'review')
  assert.deepEqual(raw.teams.z, { stage: 'review', paths: ['x'] })
  raw = A.unsetIn(raw, ['teams', 'z', 'paths'], 2)
  raw = A.turnTeamOff(A.setIn(raw, ['teams', 'z', 'min'], 1), 'z')
  assert.deepEqual(raw.teams.z, { stage: 'review', max: 0 })
  raw = A.turnTeamOn(raw, 'z')
  assert.deepEqual(raw.teams.z, { stage: 'review' })
  let r2 = A.turnTeamOff({}, 'reviewers')
  assert.deepEqual(r2, { teams: { reviewers: { max: 0 } } })
  assert.deepEqual(A.turnTeamOn(r2, 'reviewers'), {})
  raw = A.deleteTeam(raw, 'z')
  assert.equal('z' in raw.teams, false)
  assert.deepEqual(A.deleteTeam({ teams: { only: { stage: 'build' } } }, 'only'), {})
  assert.deepEqual(A.splitList(' Read, , Grep ,'), ['Read', 'Grep'])
})

test('graph teams: effective order, then refused teams of raw', () => {
  const effective = { ...DEFAULT_CONFIG }
  const raw = { teams: { reviewers: { model: 'x' }, sec: { stage: 'review', max: 2 }, nostage: { description: 'd' } } }
  const teams = A.graphTeams(raw, effective, DEFAULT_CONFIG)
  assert.deepEqual(teams.map((t) => t.name), ['critics', 'implementers', 'testers', 'reviewers', 'sec', 'nostage'])
  const sec = teams.find((t) => t.name === 'sec')
  assert.equal(sec.incomplete, true); assert.equal(sec.stage, 'review'); assert.equal(sec.max, 2)
  assert.equal(teams.find((t) => t.name === 'nostage').stage, 'build')
  assert.equal(teams.find((t) => t.name === 'reviewers').inRaw, true)
  assert.equal(teams.find((t) => t.name === 'critics').inRaw, false)
  assert.equal(A.kindOf(teams[0]), 'built-in')
  assert.equal(A.kindOf({ isBuiltin: false, base: 'testers' }), 'extends testers')
  assert.equal(A.kindOf(sec), 'your own')
})

// ---------------------------------------------------------------- the stages

const ctx = A.stageCtx(DEFAULT_CONFIG, DEFAULT_CONFIG)
const yamlOf = (raw) => (Object.keys(raw).length ? dump(raw, { lineWidth: -1, noRefs: true }) : '')
const plain = (list) => list.map(({ sendsBackWritten, problem, sendsBackProblem, ...s }) => s)

/**
 * What atelier reads of what the page wrote: no problem, and the very
 * stages the page draws (its own copy of the reading, raw's list as it is).
 */
function readBack(raw) {
  const { config, problems } = parseConfig(yamlOf(raw), DEFAULT_CONFIG)
  assert.deepEqual(problems, [], yamlOf(raw))
  const shown = A.workingStages(raw, A.stageCtx(config, DEFAULT_CONFIG))
  assert.deepEqual(plain(shown), plain(config.stages), yamlOf(raw))
  return config
}

test('stages: the page reads an entry as atelier does', () => {
  assert.deepEqual(plain(A.DEFAULT_STAGES), plain(DEFAULT_CONFIG.stages))
  const lists = [
    {},
    { stages: ['design', 'build', 'tests', 'review', { name: 'qa', description: 'Run the app.' }] },
    { stages: ['design', 'build', 'tests', { name: 'review', sends_back: false, decisions: false }] },
    { stages: ['design', { name: 'build', orchestrator: false }, 'tests', { name: 'review', decisions: 'now' }] },
    { orchestrator: { model: 'sonnet', effort: 'high' }, stages: ['design', { name: 'build', orchestrator: { effort: 'low', prompt: 'Small tasks.' } }, 'tests', 'review'] },
    { stages: ['design', 'build', { name: 'tests', run: 'pnpm test' }, { name: 'review', sends_back: { rounds: 2 } }] },
    { max_rounds: 2, stages: ['design', 'build', 'tests', 'review'] },
    { stages: ['design', 'build', { name: 'e2e', run: 'npm run e2e', sends_back: { to: 'build', rounds: 3, then: 'ask' } }, { name: 'qa', orchestrator: true, sends_back: { to: 'build' }, decisions: 'end' }] },
    { stages: ['design'] },
    // review alone after design: its usual sends_back has nowhere to go, and is dropped
    { stages: ['design', 'review'] },
    { stages: ['build', 'review', 'tests'] },
  ]
  for (const raw of lists) readBack(raw)
  const alone = A.workingStages({ stages: ['design', 'review'] }, ctx)
  assert.equal(alone[1].sendsBack, null)
  // a sends_back the file writes and that points nowhere: atelier refuses it, the page says why
  const wrong = A.workingStages({ stages: ['design', { name: 'review', sends_back: { to: 'build' } }, 'build'] }, ctx)
  assert.match(wrong[1].sendsBackProblem, /not a stage placed before review/)
  assert.notDeepEqual(parseConfig(yamlOf({ stages: ['design', { name: 'review', sends_back: { to: 'build' } }, 'build'] })).problems, [])
  // what atelier refuses of an entry, the page sees too
  assert.match(A.stageFromRaw({ name: 'qa', run: '' }, ctx).problem, /needs its command/)
  assert.match(A.stageFromRaw({ name: 'build', run: 'make' }, ctx).problem, /orchestrator and a command/)
  assert.match(A.stageFromRaw({ name: 'qa', orchestrator: 'lead' }, ctx).problem, /Only design/)
  assert.equal(A.stageFromRaw('tests', ctx).problem, '')
})

test('stages: the default list is no key at all; a new key goes before the teams', () => {
  assert.deepEqual(A.writeStageList({ max_rounds: 1, stages: ['build'] }, ['design', 'build', 'tests', 'review']), { max_rounds: 1 })
  assert.deepEqual(A.writeStageList({ stages: ['build'] }, ['design', 'build', { name: 'tests' }, { name: 'review' }]), {})
  // the three of the stages before tests is no longer the default
  assert.deepEqual(A.writeStageList({}, ['design', 'build', 'review']), { stages: ['design', 'build', 'review'] })
  const out = A.writeStageList({ max_rounds: 1, teams: { a: { stage: 'build' } }, lead: {} }, ['build'])
  assert.deepEqual(Object.keys(out), ['max_rounds', 'stages', 'teams', 'lead'])
  assert.deepEqual(Object.keys(A.writeStageList({ a: 1, stages: ['build'], b: 2 }, ['design', 'build'])), ['a', 'stages', 'b'])
})

test('stages: the list is written the first time from the stages in force, with only what differs', () => {
  assert.deepEqual(A.stageList({}, ctx), ['design', 'build', 'tests', 'review'])
  const eff = parseConfig(yamlOf({ orchestrator: { model: 'sonnet' }, stages: ['design', { name: 'build', orchestrator: { effort: 'high' } }, 'tests', { name: 'review', decisions: 'now', sends_back: false }, { name: 'qa', run: 'make qa' }] })).config
  const c = A.stageCtx(eff, DEFAULT_CONFIG)
  assert.deepEqual(A.stageList({}, c), ['design', { name: 'build', orchestrator: { effort: 'high' } }, 'tests', { name: 'review', sends_back: false, decisions: 'now' }, { name: 'qa', run: 'make qa' }])
  // raw's own list wins, as a copy
  const raw = { stages: ['build'] }
  A.stageList(raw, ctx).push('review')
  assert.deepEqual(raw.stages, ['build'])
})

test('stages: each key of an entry, written as little as says it, and read back by atelier', () => {
  // a stage of one's own: a name and nothing else
  let raw = A.addStage({}, ctx, 'qa')
  assert.deepEqual(raw, { stages: ['design', 'build', 'tests', 'review', { name: 'qa' }] })
  readBack(raw)
  // description: one's own; emptied, the key goes
  raw = A.setStageField(raw, ctx, 'qa', 'description', 'Run the app.')
  assert.deepEqual(raw.stages[4], { name: 'qa', description: 'Run the app.' })
  assert.equal(A.stageFieldSet(raw, 'qa', 'description'), true)
  readBack(raw)
  assert.deepEqual(A.setStageField(raw, ctx, 'qa', 'description', '').stages[4], { name: 'qa' })
  raw = A.unsetStageField(raw, ctx, 'qa', 'description')
  // how it works: with an orchestrator, its own settings over the top-level ones, then a command, then none
  raw = A.setStageMode(raw, ctx, 'qa', 'orchestrated')
  assert.deepEqual(raw.stages[4], { name: 'qa', orchestrator: true })
  readBack(raw)
  raw = A.setStageOrch(raw, ctx, 'qa', 'model', 'sonnet')
  raw = A.setStageOrch(raw, ctx, 'qa', 'prompt', 'Split by page.')
  assert.deepEqual(raw.stages[4], { name: 'qa', orchestrator: { model: 'sonnet', prompt: 'Split by page.' } })
  assert.equal(A.stageOrchSet(raw, 'qa', 'model'), true)
  assert.equal(A.stageOrchSet(raw, 'qa', 'effort'), false)
  assert.equal(readBack(raw).stages[4].orchestrator.model, 'sonnet')
  raw = A.setStageOrch(A.setStageOrch(raw, ctx, 'qa', 'model', undefined), ctx, 'qa', 'prompt', undefined)
  assert.deepEqual(raw.stages[4], { name: 'qa', orchestrator: true })
  raw = A.setStageMode(raw, ctx, 'qa', 'command')
  // a command with none yet: atelier refuses it until there is one
  assert.deepEqual(raw.stages[4], { name: 'qa', run: '' })
  assert.notDeepEqual(parseConfig(yamlOf(raw)).problems, [])
  raw = A.setStageField(raw, ctx, 'qa', 'run', 'npm run e2e')
  assert.deepEqual(raw.stages[4], { name: 'qa', run: 'npm run e2e' })
  assert.equal(readBack(raw).stages[4].mode, 'command')
  raw = A.setStageMode(raw, ctx, 'qa', 'parallel')
  assert.deepEqual(raw.stages[4], { name: 'qa' })
  // sends back: to a stage before it, the whole mapping written; its rounds and what then
  raw = A.setSendsBack(raw, ctx, 'qa', { to: 'build', rounds: 1, then: 'continue' })
  assert.deepEqual(raw.stages[4], { name: 'qa', sends_back: { to: 'build', rounds: 1, then: 'continue' } })
  raw = A.setSendsBack(raw, ctx, 'qa', { to: 'tests', rounds: 2, then: 'ask' })
  assert.deepEqual(readBack(raw).stages[4].sendsBack, { to: 'tests', rounds: 2, then: 'ask' })
  raw = A.setSendsBack(raw, ctx, 'qa', null)
  assert.deepEqual(raw.stages[4], { name: 'qa' })
  // decisions
  raw = A.setDecisions(raw, ctx, 'qa', 'now')
  assert.deepEqual(raw.stages[4], { name: 'qa', decisions: 'now' })
  readBack(raw)
  raw = A.setDecisions(raw, ctx, 'qa', null)
  assert.deepEqual(raw.stages[4], { name: 'qa' })
  // removed, the list is the default again: no key at all
  assert.deepEqual(A.removeStage(raw, ctx, 'qa'), {})
})

test('stages: a built-in stage\'s usual settings, taken away with false, and the key gone when back to them', () => {
  // review: its sends_back and its decisions off
  let raw = A.setSendsBack({}, ctx, 'review', null)
  assert.deepEqual(raw, { stages: ['design', 'build', 'tests', { name: 'review', sends_back: false }] })
  assert.equal(readBack(raw).stages[3].sendsBack, null)
  raw = A.setDecisions(raw, ctx, 'review', null)
  assert.deepEqual(raw.stages[3], { name: 'review', sends_back: false, decisions: false })
  readBack(raw)
  // back to what review has by default: the entry is its bare name, and the list the default
  raw = A.setDecisions(raw, ctx, 'review', 'end')
  raw = A.setSendsBack(raw, ctx, 'review', { to: 'build', rounds: 1, then: 'continue' })
  assert.deepEqual(raw, {})
  // the marker that unsets a key does as much
  assert.deepEqual(A.unsetStageField(A.setDecisions({}, ctx, 'review', 'now'), ctx, 'review', 'decisions'), {})
  // review sends back twice, then stops
  raw = A.setSendsBack({}, ctx, 'review', { to: 'build', rounds: 2, then: 'stop' })
  assert.deepEqual(readBack(raw).stages[3].sendsBack, { to: 'build', rounds: 2, then: 'stop' })
  // build without an orchestrator: false; with one again, nothing
  raw = A.setStageMode({}, ctx, 'build', 'parallel')
  assert.deepEqual(raw.stages[1], { name: 'build', orchestrator: false })
  assert.equal(readBack(raw).stages[1].mode, 'parallel')
  assert.deepEqual(A.setStageMode(raw, ctx, 'build', 'orchestrated'), {})
  // build's orchestrator over the top-level one
  raw = A.setStageOrch({}, ctx, 'build', 'effort', 'high')
  assert.deepEqual(raw.stages[1], { name: 'build', orchestrator: { effort: 'high' } })
  assert.equal(readBack(raw).stages[1].orchestrator.effort, 'high')
  assert.deepEqual(A.setStageOrch(raw, ctx, 'build', 'effort', undefined), {})
  // tests: a command of its own, then the project's again; its rounds follow max_rounds unless it says so
  raw = A.setStageField({}, ctx, 'tests', 'run', 'pnpm test')
  assert.deepEqual(raw.stages[2], { name: 'tests', run: 'pnpm test' })
  readBack(raw)
  assert.deepEqual(A.setStageField(raw, ctx, 'tests', 'run', ''), {})
  const two = A.stageCtx(parseConfig('max_rounds: 2\n').config, DEFAULT_CONFIG)
  assert.equal(A.usualStage('tests', two).sendsBack.rounds, 2)
  assert.deepEqual(A.setSendsBack({ max_rounds: 2 }, two, 'tests', { to: 'build', rounds: 2, then: 'ask' }), { max_rounds: 2 })
  raw = A.setSendsBack({ max_rounds: 2 }, two, 'tests', { to: 'build', rounds: 4, then: 'ask' })
  assert.equal(readBack(raw).stages[2].sendsBack.rounds, 4)
  // a description of its own on a built-in stage, and back
  raw = A.setStageField({}, ctx, 'build', 'description', 'one task at a time')
  assert.deepEqual(raw.stages[1], { name: 'build', description: 'one task at a time' })
  assert.deepEqual(A.setStageField(raw, ctx, 'build', 'description', 'task by task'), {})
})

test('stages: where a stage may send back', () => {
  const list = A.workingStages({ stages: ['design', 'build', 'tests', 'review', { name: 'qa' }] }, ctx)
  assert.deepEqual(A.sendsBackTargets(list, 'qa'), ['build', 'tests', 'review'])
  assert.deepEqual(A.sendsBackTargets(list, 'build'), [])
  assert.deepEqual(A.sendsBackTargets(list, 'nope'), [])
  // with no design, the first stage of the run is a target
  assert.deepEqual(A.sendsBackTargets(A.workingStages({ stages: ['build', 'review'] }, ctx), 'review'), ['build'])
})

test('stages: add one of your own, and the built-in ones back', () => {
  assert.equal(A.freeStageName(['design', 'build', 'tests', 'review']), 'qa')
  assert.equal(A.freeStageName(['qa', 'stage-1']), 'stage-2')
  assert.deepEqual(A.addStage({}, ctx, 'qa').stages, ['design', 'build', 'tests', 'review', { name: 'qa' }])
  assert.deepEqual(A.addStage({ stages: ['design', { name: 'qa' }] }, ctx, 'qa'), { stages: ['design', { name: 'qa' }] })
  const raw = { stages: ['build', 'review'] }
  assert.deepEqual(A.addBuiltinStage(raw, ctx, 'design').stages, ['design', 'build', 'review'])
  assert.deepEqual(A.addBuiltinStage(raw, ctx, 'tests').stages, ['build', 'review', 'tests'])
  assert.equal(A.addBuiltinStage(raw, ctx, 'qa'), raw)
  assert.deepEqual(A.addBuiltinStage({ stages: ['design', 'build', 'review'] }, ctx, 'tests'), { stages: ['design', 'build', 'review', 'tests'] })
})

test('stages: names', () => {
  assert.match(A.stageNameProblem('', []), /needs a name/)
  assert.match(A.stageNameProblem('QA', []), /lower-case/)
  assert.match(A.stageNameProblem('lead', []), /taken/)
  assert.match(A.stageNameProblem('orchestrator', []), /taken/)
  assert.match(A.stageNameProblem('tests', []), /built-in/)
  assert.match(A.stageNameProblem('qa', ['qa']), /already/)
  assert.equal(A.stageNameProblem('e2e', ['qa']), '')
})

test('stages: rename moves the teams of raw and the sends_back that name it; a built-in stage keeps its name', () => {
  const raw = { stages: ['design', 'build', { name: 'qa', description: 'x' }, { name: 'late', sends_back: { to: 'qa' } }], teams: { e2e: { stage: 'qa', prompt: 'p' }, docs: { stage: 'build', prompt: 'p' } } }
  const out = A.renameStage(raw, ctx, 'qa', 'smoke')
  assert.deepEqual(out.stages, ['design', 'build', { name: 'smoke', description: 'x' }, { name: 'late', sends_back: { to: 'smoke' } }])
  assert.deepEqual(out.teams, { e2e: { stage: 'smoke', prompt: 'p' }, docs: { stage: 'build', prompt: 'p' } })
  assert.equal(A.renameStage(raw, ctx, 'build', 'make'), raw)
  readBack(out)
})

test('stages: moved by its title among the stages after design, or one place; design stays first', () => {
  const raw = { stages: ['design', 'build', 'tests', 'review'] }
  assert.deepEqual(A.moveStageTo(raw, ctx, 'tests', 2).stages, ['design', 'build', 'review', 'tests'])
  assert.deepEqual(A.moveStageTo(raw, ctx, 'review', 0).stages, ['design', 'review', 'build', 'tests'])
  assert.equal(A.moveStageTo(raw, ctx, 'design', 2), raw)
  assert.equal(A.moveStageTo(raw, ctx, 'build', 0), raw)
  assert.deepEqual(A.moveStage({}, ctx, 'tests', 1).stages, ['design', 'build', 'review', 'tests'])
  assert.equal(A.moveStage(raw, ctx, 'build', -1), raw)
  assert.equal(A.moveStage(raw, ctx, 'design', 1), raw)
  // where a drop lands: slots are frames with the gap after each
  const slots = [{ name: 'build', left: 0, right: 336 }, { name: 'tests', left: 336, right: 672 }, { name: 'review', left: 672, right: 1008 }]
  assert.equal(A.dropSlot(slots, 'tests', 0), 1)
  // it takes another's place once its middle passes the other's
  assert.equal(A.dropSlot(slots, 'tests', 200), 1)
  assert.equal(A.dropSlot(slots, 'tests', 340), 2)
  assert.equal(A.dropSlot(slots, 'tests', -340), 0)
  assert.equal(A.dropSlot(slots, 'nope', 0), -1)
  // a stage moved after its target loses a usual sends_back silently, and one it wrote is refused
  readBack(A.moveStageTo({}, ctx, 'build', 2))
})

test('stages: remove, and its refusals', () => {
  assert.deepEqual(A.removeStage({}, ctx, 'review').stages, ['design', 'build', 'tests'])
  assert.match(A.stageRemoveProblem({}, 'design', [{ name: 'design' }]), /one stage at least/)
  const raw = { stages: ['design', 'build', { name: 'qa' }, { name: 'late', sends_back: { to: 'qa' } }], teams: { e2e: { stage: 'qa', prompt: 'p' } } }
  assert.match(A.stageRemoveProblem(raw, 'qa'), /late sends back to it/)
  assert.equal(A.removeStage(raw, ctx, 'qa'), raw)
  assert.match(A.stageRemoveProblem({ ...raw, stages: ['design', 'build', { name: 'qa' }] }, 'qa'), /teams in it first: e2e/)
  // a built-in stage's usual sends_back to build does not hold build back
  assert.equal(A.stageRemoveProblem({}, 'build'), '')
  readBack(A.removeStage({}, ctx, 'build'))
})

// ---------------------------------------------------------------- the graph

/** The page's graph of a raw config: the stages and teams it shows, laid out, and its arrows. */
function graphOf(raw, more) {
  const { config } = parseConfig(yamlOf(raw), DEFAULT_CONFIG)
  const eff = more ? more(config) : config
  const c = A.stageCtx(eff, DEFAULT_CONFIG)
  const shown = A.workingStages(raw, c)
  const teams = A.graphTeams(raw, eff, DEFAULT_CONFIG, shown)
  const L = A.layoutGraph(shown, teams)
  const E = A.flowEdges(L)
  const { edges, labels } = A.routeEdges(E, L, 's:build')
  return { shown, teams, L, E, edges, labels }
}
const meet = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const inside = (a, f) => a.x >= f.x && a.y >= f.y && a.x + a.w <= f.x + f.w && a.y + a.h <= f.y + f.h

/** Nothing lies over anything: frames, the cards outside them, the cards of a frame, the labels of the arrows, "Add a stage". */
function clear(G) {
  const { L, labels, edges } = G
  const inFrames = new Set(L.frames.flatMap((f) => f.items.map((n) => n.id)))
  const loose = Object.keys(L.box).filter((id) => !inFrames.has(id)).map((id) => ({ k: id, ...L.box[id] }))
  const rects = L.frames.map((f) => ({ k: 'frame ' + f.stage.name, x: f.x, y: f.y, w: f.w, h: f.h })).concat(loose, labels.map((l) => ({ k: 'label ' + l.text, ...A.labelBox(l) })))
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) assert.ok(!meet(rects[i], rects[j]), rects[i].k + ' over ' + rects[j].k)
  for (const f of L.frames) {
    const cards = f.items.map((n) => ({ k: n.id, ...L.box[n.id] }))
    for (const c of cards) assert.ok(inside(c, f), c.k + ' outside ' + f.stage.name)
    for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) assert.ok(!meet(cards[i], cards[j]), cards[i].k + ' over ' + cards[j].k)
    // the title of the frame keeps its room
    for (const c of cards) assert.ok(c.y >= f.y + A.GEOM.HEAD, c.k + ' under the title of ' + f.stage.name)
  }
  // the arrows back run over the frames, those to You under them
  for (const b of L.backs) assert.ok(b.y < L.top - 20 && b.y > 0)
  for (const d of L.decides) assert.ok(d.y > L.top + L.FH + 20 && d.y < L.boardH)
  assert.ok(edges.every((e) => !/NaN|undefined/.test(e.d + e.head)))
  assert.ok(Math.max(...rects.map((r) => r.x + r.w)) <= L.boardW && Math.max(...rects.map((r) => r.y + r.h)) <= L.boardH)
}
const kinds = (E, kind) => E.filter((e) => e.kind === kind).map((e) => e.from + '>' + e.to)
const handLabels = (E) => E.filter((e) => e.kind === 'hand').map((e) => e.label)

test('graph: the default pipeline, a frame per stage', () => {
  const G = graphOf({})
  const { L, E } = G
  assert.deepEqual(L.frames.map((f) => f.stage.name), ['design', 'build', 'tests', 'review'])
  assert.deepEqual(L.frames.map((f) => f.items.map((n) => n.id)), [
    ['lead', 't:critics', 'g-design'], ['o:build', 't:implementers', 't:testers', 'g-build'], ['c:tests'], ['t:reviewers', 'g-review'],
  ])
  assert.equal(L.leadAlone, false)
  assert.ok(L.box.spec.x + L.box.spec.w < L.frames[0].x && L.frames[3].x + L.frames[3].w < L.box.done.x)
  assert.deepEqual(kinds(E, 'hand'), ['spec>s:design', 's:design>s:build', 's:build>s:tests', 's:tests>s:review', 's:review>done'])
  assert.deepEqual(handLabels(E), ['request', 'spec', 'change', 'pass', 'report'])
  assert.deepEqual(kinds(E, 'back'), ['s:tests>s:build', 's:review>s:build'])
  assert.deepEqual(E.filter((e) => e.kind === 'back').map((e) => e.label), ['fails · 3 rounds · then ask', 'to fix · 1 round · then continue'])
  assert.deepEqual(kinds(E, 'decide'), ['s:review>done'])
  // the two arrows into build: tests, the nearer, lower and landing further right
  const [t, r] = L.backs
  assert.ok(t.y > r.y && t.x2 > r.x2)
  clear(G)
  // lit: the arrows of the stage selected, build's: two hand-overs and the two arrows back into it
  assert.equal(G.edges.filter((e) => e.width > 2).length, 4)
})

test('graph: a stage of one\'s own that declares nothing only hands over', () => {
  const G = graphOf({ stages: ['design', 'build', 'tests', 'review', { name: 'qa' }] })
  const { L, E } = G
  assert.deepEqual(L.frames.map((f) => f.stage.name), ['design', 'build', 'tests', 'review', 'qa'])
  assert.deepEqual(E.filter((e) => e.from === 's:qa' || e.to === 's:qa').map((e) => e.kind + ' ' + e.from + '>' + e.to), ['hand s:review>s:qa', 'hand s:qa>done'])
  assert.equal(kinds(E, 'back').length, 2)
  // no team on: a run passes it over
  const qa = L.frames[4]
  assert.equal(qa.passed, true)
  assert.equal(A.stageLine(qa.stage, qa.passed), 'passed over: no team is on')
  assert.deepEqual(qa.items.map((n) => n.id), ['g-qa'])
  clear(G)
})

test('graph: two stages sending back to build, a third to tests', () => {
  const raw = { stages: ['design', 'build', 'tests', 'review', { name: 'qa', sends_back: { to: 'build', rounds: 2, then: 'ask' } }, { name: 'smoke', run: 'make smoke', sends_back: { to: 'tests' } }] }
  readBack(raw)
  const G = graphOf(raw)
  const { L, E } = G
  assert.deepEqual(kinds(E, 'back'), ['s:tests>s:build', 's:review>s:build', 's:qa>s:build', 's:smoke>s:tests'])
  const by = Object.fromEntries(L.backs.map((b) => [b.stage.name, b]))
  // each lane above the lanes of the arrows it spans; landings into build apart, the farthest sender leftmost
  assert.ok(by.tests.y > by.review.y && by.review.y > by.qa.y)
  assert.ok(by.qa.x2 < by.review.x2 && by.review.x2 < by.tests.x2)
  // smoke to tests spans qa's and review's ways: above them both
  assert.ok(by.smoke.y < by.review.y && by.smoke.y < by.qa.y)
  assert.equal(E.find((e) => e.from === 's:qa' && e.kind === 'back').label, 'to fix · 2 rounds · then ask')
  assert.equal(E.find((e) => e.from === 's:smoke' && e.kind === 'back').label, 'fails · 1 round · then continue')
  clear(G)
})

test('graph: arrows that only chain share a lane', () => {
  // review back to tests, tests back to build: their ways do not overlap
  const G = graphOf({ stages: ['design', 'build', 'tests', { name: 'review', sends_back: { to: 'tests' } }] })
  assert.deepEqual(G.L.backs.map((b) => b.lane), [0, 0])
  clear(G)
})

test('graph: design alone', () => {
  const G = graphOf({ stages: ['design'] })
  const { L, E } = G
  assert.deepEqual(L.frames.map((f) => f.stage.name), ['design'])
  assert.deepEqual(kinds(E, 'hand'), ['spec>s:design', 's:design>done'])
  assert.deepEqual(handLabels(E), ['request', 'spec'])
  assert.match(E[1].what, /ends at design/)
  assert.equal(L.backs.length + L.decides.length, 0)
  clear(G)
})

test('graph: no design, the lead stands alone before the run', () => {
  const G = graphOf({ stages: ['build', 'tests'] })
  const { L, E } = G
  assert.equal(L.leadAlone, true)
  assert.ok(L.box.lead && L.box.spec.x < L.box.lead.x && L.box.lead.x + L.box.lead.w < L.frames[0].x)
  assert.deepEqual(kinds(E, 'hand'), ['spec>lead', 'lead>s:build', 's:build>s:tests', 's:tests>done'])
  assert.deepEqual(handLabels(E), ['request', 'spec', 'change', 'pass'])
  clear(G)
})

test('graph: a command stage', () => {
  const raw = { stages: ['design', 'build', 'tests', { name: 'e2e', run: 'npm run e2e' }, 'review'] }
  readBack(raw)
  const G = graphOf(raw)
  const e2e = G.L.frames.find((f) => f.stage.name === 'e2e')
  assert.equal(e2e.stage.mode, 'command')
  assert.deepEqual(e2e.items.map((n) => n.id), ['c:e2e'])
  assert.equal(e2e.passed, false)
  assert.deepEqual(handLabels(G.E), ['request', 'spec', 'change', 'pass', 'pass', 'report'])
  // it declares nothing: no arrow of its own but the hand-over
  assert.deepEqual(G.E.filter((e) => e.kind !== 'hand' && (e.from === 's:e2e' || e.to === 's:e2e')), [])
  // a team at a command stage is not shown: no team works there
  const teams = A.graphTeams({}, { ...DEFAULT_CONFIG, teams: DEFAULT_CONFIG.teams.concat([{ ...DEFAULT_CONFIG.teams[3], name: 'x', isBuiltin: false, stage: 'e2e' }]) }, DEFAULT_CONFIG, G.shown)
  assert.equal(teams.some((t) => t.name === 'x'), false)
  clear(G)
})

test('graph: a stage with an orchestrator and three teams, keeping decisions now', () => {
  const raw = {
    stages: ['design', 'build', 'tests', 'review', { name: 'qa', orchestrator: { model: 'sonnet' }, decisions: 'now', sends_back: { to: 'build' } }],
    teams: { 'reviewers-2': { extends: 'reviewers', stage: 'qa' }, 'implementers-2': { extends: 'implementers', stage: 'qa', paths: ['e2e/**'] }, explorer: { stage: 'qa', prompt: 'Try the main paths.' } },
  }
  readBack(raw)
  const G = graphOf(raw)
  const { L, E } = G
  const qa = L.frames.find((f) => f.stage.name === 'qa')
  assert.deepEqual(qa.items.map((n) => n.id), ['o:qa', 't:reviewers-2', 't:implementers-2', 't:explorer', 'g-qa'])
  assert.equal(qa.stage.orchestrator.model, 'sonnet')
  // its teams write: one owns paths
  assert.equal(qa.writes, true)
  assert.equal(handLabels(E)[5], 'change')
  // every frame as tall as the tallest
  assert.ok(L.frames.every((f) => f.h === qa.h) && qa.h >= A.GEOM.HEAD + 5 * A.GEOM.HN)
  assert.deepEqual(kinds(E, 'decide'), ['s:qa>done', 's:review>done'])
  // the nearer to You runs higher and lands further left
  const [near, far] = L.decides
  assert.ok(near.stage.name === 'qa' && near.y < far.y && near.x2 < far.x2)
  assert.equal(E.find((e) => e.kind === 'decide' && e.from === 's:qa').label, 'to decide · now')
  clear(G)
})

test('graph: the stage being set up is drawn as raw says it, while atelier refuses it', () => {
  // a command with none yet: atelier keeps the default list, the page draws qa where it is
  const G = graphOf({ stages: ['design', 'build', 'tests', 'review', { name: 'qa', run: '' }] })
  assert.deepEqual(G.L.frames.map((f) => f.stage.name), ['design', 'build', 'tests', 'review', 'qa'])
  assert.match(G.shown[4].problem, /needs its command/)
  // a sends_back that points nowhere: no arrow
  const H = graphOf({ stages: ['design', { name: 'review', sends_back: { to: 'build' } }, 'build'] })
  assert.deepEqual(kinds(H.E, 'back'), [])
  clear(H)
})

test('teams: a team writes when it has paths; its colour is its stage\'s', () => {
  const G = graphOf({})
  const t = (name) => G.teams.find((x) => x.name === name)
  assert.equal(A.writes(t('implementers')), true)
  assert.equal(A.writes(t('reviewers')), false)
  assert.equal(A.colorOf(t('critics'), G.shown), 'var(--design)')
  assert.equal(A.colorOf(t('testers'), G.shown), 'var(--test)')
  assert.equal(A.colorOf(t('reviewers'), G.shown), 'var(--review)')
  assert.equal(A.stageColor({ name: 'qa', mode: 'command' }), 'var(--test)')
  // a refused team of yours is shown at build, else at the first stage of the run that takes teams
  const list = A.workingStages({ stages: ['design', 'tests', { name: 'qa' }] }, ctx)
  assert.equal(A.teamFallback('x', {}, DEFAULT_CONFIG, list).stage, 'qa')
  assert.equal(A.teamFallback('x', { stage: 'tests' }, DEFAULT_CONFIG, list).stage, 'qa')
  assert.equal(A.teamFallback('x', { paths: ['a/**'] }, DEFAULT_CONFIG, list).permissionMode, 'acceptEdits')
})

test('teams: a refused team has every key of atelier\'s; skills and claude_md as the page writes them read back', () => {
  const fallback = A.teamFallback('x', {}, DEFAULT_CONFIG)
  assert.deepEqual(Object.keys(fallback).sort(), Object.keys(DEFAULT_CONFIG.teams[0]).sort())
  assert.deepEqual([fallback.skills, fallback.claudeMd], [[], true])
  let raw = A.setIn({}, ['teams', 'testers', 'skills'], A.splitList('my-plugin:tdd, code-review'))
  raw = A.setIn(raw, ['teams', 'testers', 'claude_md'], false)
  const { config, problems } = parseConfig(yamlOf(raw), DEFAULT_CONFIG)
  assert.deepEqual(problems, [], yamlOf(raw))
  const testers = config.teams.find((x) => x.name === 'testers')
  assert.deepEqual([testers.skills, testers.claudeMd], [['my-plugin:tdd', 'code-review'], false])
  // unset, they are back to the defaults
  raw = A.unsetIn(A.unsetIn(raw, ['teams', 'testers', 'skills']), ['teams', 'testers', 'claude_md'])
  assert.deepEqual(parseConfig(yamlOf(raw), DEFAULT_CONFIG).config, DEFAULT_CONFIG)
})

test('orchestrators: skills as the page writes them, at the top and on a stage, read back by atelier', () => {
  // by default: none, at the top and on build
  assert.deepEqual(ctx.orchestrator.skills, [])
  assert.deepEqual(A.usualStage('build', ctx).orchestrator.skills, [])
  // the top-level list, as the lead's Orchestrators, by default tab writes it
  let raw = A.setIn({}, ['orchestrator', 'skills'], A.splitList('my-plugin:plan, code-review'))
  let eff = readBack(raw)
  assert.deepEqual(eff.orchestrator.skills, ['my-plugin:plan', 'code-review'])
  assert.deepEqual(eff.stages[1].orchestrator.skills, ['my-plugin:plan', 'code-review'])
  // a stage's own list over it, as its Orchestrator tab writes it, with the set-here mark
  const c = A.stageCtx(eff, DEFAULT_CONFIG)
  assert.deepEqual(A.usualStage('build', c).orchestrator.skills, ['my-plugin:plan', 'code-review'])
  raw = A.setStageOrch(raw, c, 'build', 'skills', A.splitList('qa:explore'))
  assert.deepEqual(raw.stages[1], { name: 'build', orchestrator: { skills: ['qa:explore'] } })
  assert.equal(A.stageOrchSet(raw, 'build', 'skills'), true)
  assert.equal(A.stageOrchSet(raw, 'build', 'model'), false)
  assert.deepEqual(A.stageFromRaw(raw.stages[1], c).orchestrator.skills, ['qa:explore'])
  eff = readBack(raw)
  assert.deepEqual(eff.stages[1].orchestrator.skills, ['qa:explore'])
  // the list written the first time from the stages in force keeps the stage's own skills, and only those
  assert.deepEqual(A.stageList({}, A.stageCtx(eff, DEFAULT_CONFIG))[1], { name: 'build', orchestrator: { skills: ['qa:explore'] } })
  // unset: the stage follows the top-level list again, and the list is no key at all
  raw = A.setStageOrch(raw, c, 'build', 'skills', undefined)
  assert.equal(A.stageOrchSet(raw, 'build', 'skills'), false)
  assert.equal(A.hasIn(raw, ['stages']), false)
  raw = A.unsetIn(raw, ['orchestrator', 'skills'])
  assert.deepEqual(parseConfig(yamlOf(raw), DEFAULT_CONFIG).config, DEFAULT_CONFIG)
})

test('worktrees: each key as the lead\'s Settings write it, read back by atelier, and the defaults again once unset', () => {
  assert.deepEqual(A.WORKTREE_FIELDS.map((w) => w.key), ['enabled', 'dir', 'branch', 'create', 'setup', 'teardown', 'timeout_seconds', 'ignore'])
  // each field reads the effective value atelier holds under its key
  for (const w of A.WORKTREE_FIELDS) assert.notEqual(DEFAULT_CONFIG.worktree[w.field], undefined, w.key)
  const sample = { enabled: false, dir: '../trees', branch: 'wip/{name}', create: 'wt switch --create "$ATELIER_BRANCH" --base "$ATELIER_BASE" --no-cd --yes', setup: 'npm ci && cp ../.env .', teardown: 'make clean', timeout_seconds: 90, ignore: A.splitList('*.log, coverage/') }
  let raw = {}
  for (const w of A.WORKTREE_FIELDS) raw = A.setIn(raw, ['worktree', w.key], sample[w.key])
  const { config, problems } = parseConfig(yamlOf(raw), DEFAULT_CONFIG)
  assert.deepEqual(problems, [], yamlOf(raw))
  for (const w of A.WORKTREE_FIELDS) assert.deepEqual(config.worktree[w.field], sample[w.key], w.key)
  // what the page shows is what it wrote, and the YAML gives it back whole
  assert.deepEqual(load(yamlOf(raw)), raw)
  // a wrong kind is a problem, and the default stays
  const wrong = parseConfig(yamlOf({ worktree: { enabled: 'yes', timeout_seconds: 0 } }), DEFAULT_CONFIG)
  assert.ok(wrong.problems.length >= 2, wrong.problems.join('; '))
  assert.equal(wrong.config.worktree.enabled, true)
  // unset key by key, the section goes, and atelier reads the defaults
  for (const w of A.WORKTREE_FIELDS) raw = A.unsetIn(raw, ['worktree', w.key])
  assert.deepEqual(raw, {})
  assert.deepEqual(parseConfig(yamlOf(raw), DEFAULT_CONFIG).config, DEFAULT_CONFIG)
})

test('graph: an arrow back carries what its stage does once its rounds are used, and its label the mark for it', () => {
  const stages = A.DEFAULT_STAGES
  const L = A.layoutGraph(stages, [])
  const E = A.flowEdges(L)
  assert.deepEqual(E.filter((e) => e.kind === 'back').map((e) => e.then), ['ask', 'continue'])
  const { labels } = A.routeEdges(E, L, null)
  assert.deepEqual(labels.filter((l) => l.mark).map((l) => [l.text, l.mark]), [['fails · 3 rounds · then ask', 'ask'], ['to fix · 1 round · then continue', 'continue']])
  // the hand-overs and the arrow to You carry none
  assert.equal(labels.filter((l) => !l.mark).length, labels.length - 2)
  // a mark takes room above its label
  const marked = labels.find((l) => l.mark)
  assert.deepEqual(A.labelBox(marked).h, 42)
  assert.equal(A.labelBox({ ...marked, mark: undefined }).h, 20)
})

// ---------------------------------------------------------------- the editor of a prompt

const joined = (lines) => lines.map((spans) => spans.map((span) => span[1]).join('')).join('\n')
const classOf = (lines, text) => (lines.flat().find((span) => span[1] === text) || [null])[0]

test('markdown: the highlight keeps every character of the text in its place', () => {
  const texts = [
    '',
    'plain',
    'ends with a new line\n',
    '\n\n',
    '# Title **bold** _it_ `code` [link](https://x.y) <https://a.b>',
    '**unclosed and *also* __this',
    'a \\*not italic\\* b and snake_case_name',
    '`` a ` b `` then ` alone',
    '- item\n  - nested *em*\n1. one\n2) two\n- [ ] task',
    '> quoted **b**',
    '```js\nconst a = **1**\n```\nafter',
    '```\nnever closed\n# not a heading',
    '***\n---\n* * *',
    '[a [nested] label](https://x.y/(z)) [no url] [x](',
    '\ttab\t- not a list',
  ]
  for (const text of texts) assert.equal(joined(A.highlight(text)), text, JSON.stringify(text))
  const lines = A.highlight('## Head\nUse **bold**, _it_ and `code`.\n- item [docs](https://d.x)\n> q\n```\nin code\n```\nsnake_case_name')
  assert.equal(classOf(lines, '## '), 'md-h md-m')
  assert.equal(classOf(lines, 'Head'), 'md-h')
  assert.equal(classOf(lines, 'bold'), 'md-b')
  assert.equal(classOf(lines, '**'), 'md-b md-m')
  assert.equal(classOf(lines, 'it'), 'md-i')
  assert.equal(classOf(lines, 'code'), 'md-c')
  assert.equal(classOf(lines, '-'), 'md-l')
  assert.equal(classOf(lines, 'docs'), 'md-a')
  assert.equal(classOf(lines, 'https://d.x'), 'md-u')
  assert.equal(classOf(lines, '> '), 'md-q md-m')
  assert.equal(classOf(lines, 'in code'), 'md-cb')
  assert.equal(classOf(lines, '```'), 'md-f')
  // a _ inside a word is no emphasis
  assert.deepEqual(lines[7], [['', 'snake_case_name']])
})

test('markdown: inline nodes, which give their source back', () => {
  for (const src of ['**a *b* c**', '***both***', '*i **b** i*', 'x \\_y\\_ z', '``a`b``', '[l *e*](u) and <http://a.b>', '** a**', '_a_b', '2 * 3 * 4']) assert.equal(A.srcOf(A.inline(src)), src, src)
  assert.deepEqual(A.inline('**a *b* c**'), [{ t: 'strong', mark: '**', kids: [{ t: 'text', src: 'a ', text: 'a ' }, { t: 'em', mark: '*', kids: [{ t: 'text', src: 'b', text: 'b' }] }, { t: 'text', src: ' c', text: ' c' }] }])
  assert.deepEqual(A.inline('***both***'), [{ t: 'strong', mark: '**', kids: [{ t: 'em', mark: '*', kids: [{ t: 'text', src: 'both', text: 'both' }] }] }])
  assert.deepEqual(A.inline('a \\*b\\*'), [{ t: 'text', src: 'a \\*b\\*', text: 'a *b*' }])
  assert.deepEqual(A.inline('[the *guide*](https://x.y)').map((n) => n.t + ':' + (n.url || '')), ['link:https://x.y'])
  // no emphasis opens before a space, or inside a word with _
  assert.deepEqual(A.inline('2 * 3 * 4').map((n) => n.t), ['text'])
  assert.deepEqual(A.inline('snake_case_name').map((n) => n.t), ['text'])
})

test('markdown: the blocks of the preview, a line break kept and a list ended by a line not under it', () => {
  const blocks = A.parseMarkdown([
    'Intro line',
    'second line',
    '- a',
    '- b',
    '  - c',
    '    more of c',
    'After the list',
    '',
    '3. three',
    '4. four',
    '',
    '## Head ##',
    '> q',
    '> - x',
    '```js',
    'code **as is**',
    '```',
    '---',
  ].join('\n'))
  assert.deepEqual(blocks.map((b) => b.t), ['p', 'list', 'p', 'list', 'h', 'quote', 'code', 'hr'])
  assert.deepEqual(blocks[0].lines.map(A.srcOf), ['Intro line', 'second line'])
  const list = blocks[1]
  assert.equal(list.ordered, false)
  assert.deepEqual(list.items[1].blocks.map((b) => b.t), ['p', 'list'])
  assert.deepEqual(list.items[1].blocks[1].items[0].blocks[0].lines.map(A.srcOf), ['c', 'more of c'])
  assert.deepEqual(blocks[2].lines.map(A.srcOf), ['After the list'])
  assert.deepEqual([blocks[3].ordered, blocks[3].start, blocks[3].items.length], [true, 3, 2])
  assert.deepEqual([blocks[4].level, A.srcOf(blocks[4].kids)], [2, 'Head'])
  assert.deepEqual(blocks[5].blocks.map((b) => b.t), ['p', 'list'])
  assert.deepEqual([blocks[6].lang, blocks[6].text], ['js', 'code **as is**'])
  // a fence never closed holds the rest
  assert.deepEqual(A.parseMarkdown('```\na\n# b').map((b) => b.t + ':' + (b.text || '')), ['code:a\n# b'])
  // blank lines between items keep one list
  assert.equal(A.parseMarkdown('- a\n\n- b').length, 1)
})

test('markdown: a link opens only on the web', () => {
  assert.equal(A.isWebLink('https://example.com/a'), true)
  assert.equal(A.isWebLink('http://localhost:3000'), true)
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'docs/a.md', '', 'mailto:a@b.c']) assert.equal(A.isWebLink(url), false, url)
})

test('markdown edits: bold, italic and code wrap the selection, or unwrap it', () => {
  assert.deepEqual(A.toggleWrap('hello world', 6, 11, '**'), { text: 'hello **world**', start: 8, end: 13 })
  assert.deepEqual(A.toggleWrap('hello **world**', 8, 13, '**'), { text: 'hello world', start: 6, end: 11 })
  assert.deepEqual(A.toggleWrap('hello **world**', 6, 15, '**'), { text: 'hello world', start: 6, end: 11 })
  // the spaces at the ends of the selection stay out
  assert.deepEqual(A.toggleWrap('a word here', 1, 7, '_'), { text: 'a _word_ here', start: 3, end: 7 })
  // nothing selected: the marks, the caret between them
  assert.deepEqual(A.toggleWrap('ab', 1, 1, '**'), { text: 'a****b', start: 3, end: 3 })
  // italic is not taken for the half of a bold
  assert.deepEqual(A.toggleWrap('__a__', 2, 3, '_'), { text: '___a___', start: 3, end: 4 })
  assert.deepEqual(A.toggleCode('run npm test now', 4, 12), { text: 'run `npm test` now', start: 5, end: 13 })
  assert.deepEqual(A.toggleCode('a\nb\nc', 0, 3), { text: '```\na\nb\n```\nc', start: 4, end: 7 })
  assert.deepEqual(A.toggleCode('```\na\nb\n```', 0, 11), { text: 'a\nb', start: 0, end: 3 })
})

test('markdown edits: a link, its address selected to be typed', () => {
  assert.deepEqual(A.insertLink('see the guide', 4, 13), { text: 'see [the guide](https://)', start: 16, end: 24 })
  assert.deepEqual(A.insertLink('see ', 4, 4), { text: 'see [](https://)', start: 5, end: 5 })
  assert.deepEqual(A.insertLink('at https://x.y now', 3, 14), { text: 'at [](https://x.y) now', start: 4, end: 4 })
})

test('markdown edits: headings and lists on the lines of the selection, which follows them', () => {
  assert.deepEqual(A.toggleHeading('Title', 2, 2), { text: '## Title', start: 5, end: 5 })
  assert.deepEqual(A.toggleHeading('## Title', 5, 5), { text: 'Title', start: 2, end: 2 })
  assert.deepEqual(A.toggleHeading('# One\ntwo', 0, 9), { text: 'One\ntwo', start: 0, end: 7 })
  assert.deepEqual(A.toggleList('a\n\nb', 0, 4, false), { text: '- a\n\n- b', start: 0, end: 8 })
  assert.deepEqual(A.toggleList('a\nb', 0, 3, true), { text: '1. a\n2. b', start: 0, end: 9 })
  assert.deepEqual(A.toggleList('1. a\n2. b', 0, 9, true), { text: 'a\nb', start: 0, end: 3 })
  // a bulleted list made numbered, its indent kept
  assert.deepEqual(A.toggleList('  - a\n  - b', 0, 11, true), { text: '  1. a\n  2. b', start: 0, end: 13 })
  // an empty line alone becomes an item
  assert.deepEqual(A.toggleList('x\n', 2, 2, false), { text: 'x\n- ', start: 4, end: 4 })
  // a selection that ends at the start of a line leaves that line out
  assert.deepEqual(A.toggleList('a\nb\nc', 0, 4, false), { text: '- a\n- b\nc', start: 0, end: 8 })
})

test('markdown edits: Enter continues a list, and ends it on an empty item', () => {
  assert.deepEqual(A.continueList('- a', 3, 3), { text: '- a\n- ', start: 6, end: 6 })
  assert.deepEqual(A.continueList('  * a', 5, 5), { text: '  * a\n  * ', start: 10, end: 10 })
  assert.deepEqual(A.continueList('9. a', 4, 4), { text: '9. a\n10. ', start: 9, end: 9 })
  assert.deepEqual(A.continueList('1) a', 4, 4), { text: '1) a\n2) ', start: 8, end: 8 })
  assert.deepEqual(A.continueList('- [x] done', 10, 10), { text: '- [x] done\n- [ ] ', start: 17, end: 17 })
  // the text after the caret goes to the new item
  assert.deepEqual(A.continueList('- ab', 3, 3), { text: '- a\n- b', start: 6, end: 6 })
  // an empty item: the list ends, the line left empty
  assert.deepEqual(A.continueList('- a\n- ', 6, 6), { text: '- a\n', start: 4, end: 4 })
  // a plain new line anywhere else
  for (const [text, at] of [['text', 4], ['-', 1], ['- a', 1], ['---', 3]]) assert.equal(A.continueList(text, at, at), null, text)
  assert.equal(A.continueList('- a', 0, 3), null)
})

test('markdown edits: Tab indents list lines or several lines, under the item above; nowhere else', () => {
  assert.equal(A.indentLines('plain', 2, 2, false), null)
  assert.equal(A.indentLines('plain', 2, 2, true), null)
  assert.deepEqual(A.indentLines('- a\n- b', 7, 7, false), { text: '- a\n  - b', start: 9, end: 9 })
  // under a numbered item, as far as its text
  assert.deepEqual(A.indentLines('1. a\n2. b', 9, 9, false), { text: '1. a\n   2. b', start: 12, end: 12 })
  assert.deepEqual(A.indentLines('1. a\n   2. b', 12, 12, true), { text: '1. a\n2. b', start: 9, end: 9 })
  assert.deepEqual(A.indentLines('- a\n  - b', 9, 9, true), { text: '- a\n- b', start: 7, end: 7 })
  // several lines: each one that is not empty, the selection kept whole
  assert.deepEqual(A.indentLines('a\n\nb', 0, 4, false), { text: '  a\n\n  b', start: 0, end: 8 })
  assert.deepEqual(A.indentLines('  a\n b', 0, 6, true), { text: 'a\nb', start: 0, end: 3 })
  // outdenting a line with no indent changes nothing, and is still the list's
  assert.deepEqual(A.indentLines('- a', 3, 3, true), { text: '- a', start: 3, end: 3 })
})
