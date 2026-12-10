// atelier workflow editor: the page. It shows the workflow of one config as a
// graph, edits that config's raw YAML object (never its effective values), and
// talks to the server of editor/server.mjs through the HTTP API of the contract.
// Preact with htm, vendored under vendor/: no build step, nothing from the network.
// The pure parts (raw get/set/unset, merge, team operations, graph layout) are
// exported, so that node can import and test them; the page only boots in a browser.
import { html, render, Component } from './vendor/preact-htm.mjs'

// The icons: 24-unit line drawings in the text's own colour. A button that shows only one carries an aria-label and a title.
const ICONS = {
  sun: 'M12 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8z M12 2v2.5 M12 19.5V22 M2 12h2.5 M19.5 12H22 M4.9 4.9l1.8 1.8 M17.3 17.3l1.8 1.8 M4.9 19.1l1.8-1.8 M17.3 6.7l1.8-1.8',
  moon: 'M20 14.2A8.2 8.2 0 0 1 9.8 4a8.2 8.2 0 1 0 10.2 10.2z',
  reset: 'M4 4v5h5 M4.6 9A8 8 0 1 1 4 12',
  fit: 'M4 9V4h5 M15 4h5v5 M20 15v5h-5 M9 20H4v-5',
  plus: 'M12 5v14 M5 12h14',
  minus: 'M5 12h14',
  close: 'M6 6l12 12 M18 6L6 18',
  down: 'M6 9l6 6l6-6',
  up: 'M6 15l6-6l6 6',
  left: 'M15 6l-6 6l6 6',
  right: 'M9 6l6 6l-6 6',
  import: 'M12 3v11 M7.5 9.5L12 14l4.5-4.5 M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
  save: 'M5 12.5l4.5 4.5L19 7.5',
  person: 'M12 12a4 4 0 1 0 0-8a4 4 0 0 0 0 8z M4.5 20.5a7.5 7.5 0 0 1 15 0',
  forward: 'M5 12h14 M13 6l6 6l-6 6',
  stop: 'M7 7h10v10H7z',
  // the editor of a prompt: its toolbar, and the control that opens it over the whole window
  heading: 'M6 5v14 M18 5v14 M6 12h12',
  bold: 'M7 5h6a3.5 3.5 0 0 1 0 7H7z M7 12h7.5a3.5 3.5 0 0 1 0 7H7z',
  italic: 'M10 5h8 M6 19h8 M14 5l-4 14',
  code: 'M9 7l-5 5l5 5 M15 7l5 5l-5 5',
  bullets: 'M10 6.5h10 M10 12h10 M10 17.5h10 M4.6 6.5a.9 .9 0 1 0 1.8 0a.9 .9 0 1 0 -1.8 0 M4.6 12a.9 .9 0 1 0 1.8 0a.9 .9 0 1 0 -1.8 0 M4.6 17.5a.9 .9 0 1 0 1.8 0a.9 .9 0 1 0 -1.8 0',
  numbers: 'M11 6.5h9 M11 12h9 M11 17.5h9 M4 5l1.6-1v5 M3.6 13.4a1.6 1.6 0 1 1 2.7 1.2L3.6 18h3',
  link: 'M10.5 13.5a4 4 0 0 0 5.6 0l2.9-2.9a4 4 0 0 0-5.6-5.6l-1 1 M13.5 10.5a4 4 0 0 0-5.6 0l-2.9 2.9a4 4 0 0 0 5.6 5.6l1-1',
  expand: 'M14 4h6v6 M10 20H4v-6 M20 4l-6.5 6.5 M4 20l6.5-6.5',
}
const icon = (name, size = 18) => html`<svg width=${size} height=${size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex: none; display: block"><path d=${ICONS[name]} /></svg>`

// ---------------------------------------------------------------- the model

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
export const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']
export const MODELS = ['haiku', 'sonnet', 'opus', 'fable']
// the worktree keys the lead's Settings show: the YAML key, its label, its kind, the Config field atelier reads it into, and a hint
export const WORKTREE_FIELDS = [
  { key: 'enabled', label: 'Each run in a worktree of its own', kind: 'switch', field: 'enabled', hint: 'Inside a git repository, a run works in a git worktree on a branch of its own: a layer of the session’s stack. Off, or outside git: in the session’s folder.' },
  { key: 'dir', label: 'Worktrees folder', kind: 'text', field: 'dir', hint: 'Where atelier makes the worktrees, from the project’s root: one folder per layer.' },
  { key: 'branch', label: 'Branch of a layer', kind: 'text', field: 'branch', hint: '{name} is the layer’s name, made from the spec’s file name.' },
  { key: 'create', label: 'Command that makes a worktree', kind: 'text', field: 'create', placeholder: 'git worktree add', hint: 'Run from the project’s root in place of git worktree add; atelier finds the worktree by its branch.' },
  { key: 'setup', label: 'Setup of a new worktree', kind: 'text', field: 'setup', placeholder: 'npm ci', hint: 'Run once in a new worktree. When it fails, the run does not start.' },
  { key: 'teardown', label: 'Teardown, before a drop', kind: 'text', field: 'teardown', placeholder: 'nothing', hint: 'Run in the worktree before /atelier drop removes it.' },
  { key: 'timeout_seconds', label: 'Wait for a worktree command, seconds', kind: 'number', field: 'timeoutSeconds', lo: 1, hi: 600, hint: 'How long each of the commands above may run, git worktree add included.' },
  { key: 'ignore', label: 'Kept out of the layers’ commits', kind: 'list', field: 'ignore', placeholder: '*.log, coverage/', hint: 'Gitignore patterns, separated by commas, beside atelier’s own (__pycache__/, node_modules/, .DS_Store and the like). Git ignores them in every worktree, through .git/info/exclude; a file the project tracks stays tracked.' },
]
/** The names atelier's own agents go by: no team takes them. */
export const TAKEN = ['lead', 'orchestrator', 'critic', 'implementer', 'tester', 'reviewer']
export const TEAM_NAME = /^[a-z][a-z0-9_-]{0,39}$/
export const CONFIG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export const isMap = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const own = (map, key) => isMap(map) && Object.prototype.hasOwnProperty.call(map, key)
export const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

/** Whether raw sets the key at path (a list of keys). */
export function hasIn(raw, path) {
  let node = raw
  for (const key of path) {
    if (!own(node, key)) return false
    node = node[key]
  }
  return true
}

export function getIn(raw, path) {
  let node = raw
  for (const key of path) {
    if (!isMap(node)) return undefined
    node = node[key]
  }
  return node
}

/** A copy of raw with the key at path set, its parent maps made where missing. */
export function setIn(raw, path, value) {
  const root = isMap(raw) ? { ...raw } : {}
  let node = root
  for (let i = 0; i < path.length - 1; i++) {
    const child = isMap(node[path[i]]) ? { ...node[path[i]] } : {}
    node[path[i]] = child
    node = child
  }
  node[path[path.length - 1]] = value
  return root
}

/**
 * A copy of raw without the key at path; a parent map left empty goes too,
 * up to the root, except the maps keepDepth keys deep or less (teams.<name>
 * of a team of the person's own is kept: deleting it would delete the team).
 */
export function unsetIn(raw, path, keepDepth = 0) {
  if (!hasIn(raw, path)) return raw
  const root = { ...raw }
  const chain = [root]
  let node = root
  for (let i = 0; i < path.length - 1; i++) {
    const child = { ...node[path[i]] }
    node[path[i]] = child
    node = child
    chain.push(child)
  }
  delete node[path[path.length - 1]]
  for (let depth = path.length - 1; depth >= 1; depth--) {
    if (depth <= keepDepth || Object.keys(chain[depth]).length > 0) break
    delete chain[depth - 1][path[depth - 1]]
  }
  return root
}

/** Lays src over dst: maps are merged key by key, anything else replaces. */
export function mergeRaw(dst, src) {
  const out = isMap(dst) ? { ...dst } : {}
  if (!isMap(src)) return out
  for (const key of Object.keys(src)) {
    out[key] = isMap(out[key]) && isMap(src[key]) ? mergeRaw(out[key], src[key]) : clone(src[key])
  }
  return out
}

/** A comma-separated text as a list. */
export const splitList = (text) => String(text).split(',').map((item) => item.trim()).filter((item) => item !== '')

export const teamsOf = (raw) => (isMap(raw) && isMap(raw.teams) ? raw.teams : {})

/** How deep unsetting a key of this team may prune: a team the file itself defines keeps its entry. */
export function keepDepth(raw, name) {
  const fields = teamsOf(raw)[name]
  return isMap(fields) && (own(fields, 'stage') || own(fields, 'extends')) ? 2 : 0
}

/** Why a team cannot take this name, or '' when it can. */
export function teamNameProblem(name, taken) {
  if (name === '') return 'A team needs a name.'
  if (!TEAM_NAME.test(name)) return 'A team’s name is lower-case letters, digits, - and _, starts with a letter, and has 40 characters at most.'
  if (TAKEN.includes(name)) return name + ' is the name of one of atelier’s own agents: ' + TAKEN.join(', ') + ' are taken.'
  if (taken.includes(name)) return 'There is already a team named ' + name + '.'
  return ''
}

/** Why a configuration of one's own cannot take this name, or '' when it can. */
export function configNameProblem(name, taken) {
  if (name === '') return 'A configuration needs a name.'
  if (!CONFIG_NAME.test(name)) return 'A name is letters, digits, ., - and _, starts with a letter or a digit, and has 64 characters at most.'
  if (taken.includes(name)) return 'There is already a configuration named ' + name + '.'
  return ''
}

export function freeName(stem, start, taken) {
  let k = start
  while (taken.includes(stem + k) || TAKEN.includes(stem + k)) k += 1
  return stem + k
}

export const addOwnTeam = (raw, name, stage) => setIn(raw, ['teams', name], { stage, description: '', prompt: '' })
export const addExtendingTeam = (raw, name, base) => setIn(raw, ['teams', name], { extends: base })

/** Re-keys a team, keeping the order of the keys. */
export function renameTeam(raw, from, to) {
  const teams = teamsOf(raw)
  if (!own(teams, from) || from === to) return raw
  const next = {}
  for (const key of Object.keys(teams)) next[key === from ? to : key] = teams[key]
  return { ...raw, teams: next }
}

export const deleteTeam = (raw, name) => unsetIn(raw, ['teams', name])

/** A team of one's own, or one that extends a built-in team, to another stage. Its paths stay: they, not the stage, say whether it writes. */
export const setTeamStage = (raw, name, stage) => setIn(raw, ['teams', name, 'stage'], stage)

/** Off: max 0, and no min. */
export const turnTeamOff = (raw, name) => unsetIn(setIn(raw, ['teams', name, 'max'], 0), ['teams', name, 'min'], 2)

/** On again: neither max nor min. */
export function turnTeamOn(raw, name) {
  const keep = keepDepth(raw, name)
  return unsetIn(unsetIn(raw, ['teams', name, 'max'], keep), ['teams', name, 'min'], keep)
}

/** What a team that atelier refuses shows: the base parseConfig gives a team of one's own, then what raw says of it. */
export function teamFallback(name, fields, defaults, stages) {
  const list = stages || stagesOf(null, defaults)
  // a team sits at any stage but a command
  const can = (stage) => list.some((s) => s.name === stage && s.mode !== 'command')
  const solo = (defaults && defaults.orchestrator) || { model: 'opus', effort: 'medium' }
  const parent = ((defaults && defaults.teams) || []).find((team) => team.isBuiltin && team.name === fields.extends)
  // shown where it says, else at its parent's stage, else at build to be completed, else at the first stage of the run that takes teams
  const spare = can('build') ? 'build' : (list.find((s) => s.mode !== 'command' && s.mode !== 'lead') || list.find((s) => s.mode !== 'command') || { name: 'build' }).name
  const stage = can(fields.stage) ? fields.stage : parent && can(parent.stage) ? parent.stage : spare
  const team = {
    name, stage, isBuiltin: false, base: parent ? parent.name : '', description: '', min: 0, max: 1, model: solo.model, effort: solo.effort, prompt: '',
    permissionMode: '', paths: [], test: { command: '' }, angles: [], tools: [], disallowedTools: [], skills: [], claudeMd: true,
  }
  for (const key of ['description', 'model', 'effort', 'prompt']) if (typeof fields[key] === 'string') team[key] = fields[key]
  for (const key of ['min', 'max']) if (Number.isInteger(fields[key])) team[key] = fields[key]
  if (Array.isArray(fields.paths)) team.paths = fields.paths.filter((item) => typeof item === 'string')
  // a team that writes has its edits accepted unless it says otherwise, as atelier reads it
  team.permissionMode = typeof fields.permission_mode === 'string' ? fields.permission_mode : team.paths.length ? 'acceptEdits' : ''
  return team
}

/**
 * The teams the graph shows: effective.teams in their order, then the teams
 * raw names that atelier refuses (incomplete), so that they can be completed.
 * A team whose stage is not in the list (or is a command, where no team
 * works) is not in force: not shown. stages: the stages the graph draws.
 */
export function graphTeams(raw, effective, defaults, stages) {
  const listed = teamsOf(raw)
  const list = stages || stagesOf(effective, defaults)
  const inList = (team) => list.some((s) => s.name === team.stage && s.mode !== 'command')
  const teams = effective && Array.isArray(effective.teams) ? effective.teams : []
  const known = new Set(teams.map((team) => team.name))
  const out = teams.filter(inList).map((team) => ({ ...team, id: 't:' + team.name, inRaw: own(listed, team.name), incomplete: false }))
  for (const name of Object.keys(listed)) {
    if (known.has(name)) continue
    const team = teamFallback(name, isMap(listed[name]) ? listed[name] : {}, defaults, list)
    out.push({ ...team, id: 't:' + name, inRaw: true, incomplete: true })
  }
  return out
}

export const kindOf = (team) => (team.isBuiltin ? 'built-in' : team.base ? 'extends ' + team.base : 'your own')
export const isTesters = (team) => team.name === 'testers' || team.base === 'testers'
/** Whether a team writes: it owns paths. One with none reads, and writes nothing. */
export const writes = (team) => Array.isArray(team.paths) && team.paths.length > 0

/** The colour of a stage: design, build and tests their own; a command teal as tests; review and the stages of one's own violet. */
export function stageColor(st) {
  if (st.name === 'design' || st.mode === 'lead') return 'var(--design)'
  if (st.name === 'build') return 'var(--impl)'
  if (st.name === 'tests' || st.mode === 'command') return 'var(--test)'
  return 'var(--review)'
}

/** A team's colour: its stage's, the testers' teal aside. */
export function colorOf(team, stages) {
  if (isTesters(team)) return 'var(--test)'
  const st = (stages || DEFAULT_STAGES).find((s) => s.name === team.stage)
  return st ? stageColor(st) : 'var(--impl)'
}

// ---------------------------------------------------------------- the stages

// The page runs in the browser and cannot import hooks/config.ts: what follows
// is its own copy of the little of it the page needs, to draw a list the
// person is still editing, which atelier may refuse until it is complete.

const SOLO = { model: 'opus', effort: 'medium', prompt: '', permissionMode: '', skills: [] }
const stageDef = (fields) => ({ isBuiltin: true, description: '', mode: 'parallel', orchestrator: null, run: '', sendsBack: null, decisions: null, ...fields })

/** The stages atelier ships, as a name alone gives them, in the order it runs them by default. */
export const BUILTIN_STAGES = ['design', 'build', 'tests', 'review']
export const DEFAULT_STAGES = [
  stageDef({ name: 'design', description: 'with you, before the run', mode: 'lead' }),
  stageDef({ name: 'build', description: 'task by task', mode: 'orchestrated', orchestrator: { ...SOLO } }),
  stageDef({ name: 'tests', description: 'the test command', mode: 'command', sendsBack: { to: 'build', rounds: 3, then: 'ask' } }),
  stageDef({ name: 'review', description: 'once the tests pass', sendsBack: { to: 'build', rounds: 1, then: 'continue' }, decisions: 'end' }),
]
/** The names a run's log gives its other parts: no stage takes them. */
export const STAGE_TAKEN = ['orchestrator', 'lead']
export const THENS = ['continue', 'stop', 'ask']
export const MOST_ROUNDS = 5
export const MODES_OF_STAGE = ['parallel', 'orchestrated', 'command']
const isBuiltinStage = (name) => BUILTIN_STAGES.includes(name)
const isStageList = (list) => Array.isArray(list) && list.length > 0 && list.every((s) => isMap(s) && typeof s.name === 'string')
const isRounds = (n) => Number.isInteger(n) && n >= 1 && n <= MOST_ROUNDS

/** The pipeline of a config: its effective stages, else the defaults', else design, build, tests, review. */
export function stagesOf(effective, defaults) {
  if (effective && isStageList(effective.stages)) return effective.stages
  return defaultStagesOf(defaults)
}

/** The built-in stages as atelier ships them. */
export const defaultStagesOf = (defaults) => (defaults && isStageList(defaults.stages) ? defaults.stages : DEFAULT_STAGES)

/**
 * What reading a stage's entry takes, besides the entry: the effective
 * stages (raw's list is written from them the first time), the built-in ones,
 * the default rounds of the tests stage (max_rounds) and the settings every
 * stage's orchestrator has unless it sets its own.
 */
export function stageCtx(effective, defaults) {
  const eff = isMap(effective) ? effective : isMap(defaults) ? defaults : {}
  const orch = isMap(eff.orchestrator) ? eff.orchestrator : {}
  return {
    stages: stagesOf(effective, defaults),
    defStages: defaultStagesOf(defaults),
    maxRounds: isRounds(eff.maxRounds) ? eff.maxRounds : 3,
    orchestrator: { ...SOLO, ...orch },
  }
}

const topOf = (ctx) => ({ ...SOLO, ...((ctx && ctx.orchestrator) || {}) })

/** A stage as a name alone gives it: a built-in one with the config's rounds and orchestrator, else a stage of one's own, which declares nothing. */
export function usualStage(name, ctx) {
  const def = isBuiltinStage(name) ? ((ctx && ctx.defStages) || DEFAULT_STAGES).find((s) => s.name === name) || DEFAULT_STAGES.find((s) => s.name === name) : null
  if (!def) return stageDef({ name, isBuiltin: false })
  const out = clone(def)
  const top = topOf(ctx)
  if (out.orchestrator) out.orchestrator = { model: top.model, effort: top.effort, prompt: top.prompt, permissionMode: top.permissionMode, skills: top.skills }
  if (name === 'tests' && out.sendsBack && ctx && isRounds(ctx.maxRounds)) out.sendsBack.rounds = ctx.maxRounds
  return out
}

/** An entry of raw.stages: the name of a built-in stage, or a mapping. */
export const entryName = (entry) => (typeof entry === 'string' ? entry : isMap(entry) && typeof entry.name === 'string' ? entry.name : '')
const indexOfStage = (list, name) => list.findIndex((entry) => entryName(entry) === name)

/** raw.stages when it is a list, else null. */
export const rawStages = (raw) => (isMap(raw) && Array.isArray(raw.stages) ? raw.stages : null)

/**
 * A stage as atelier reads its entry: what the entry leaves out is the
 * stage's usual setting. problem says why atelier refuses the entry, or is ''.
 * sendsBackWritten: the entry writes its sends_back (one that points nowhere
 * is then refused, where a built-in's usual one is dropped).
 */
export function stageFromRaw(entry, ctx) {
  const name = entryName(entry), f = isMap(entry) ? entry : {}
  const usual = usualStage(name, ctx), top = topOf(ctx)
  // who works inside: the lead, an orchestrator (its settings), every team at once (null)
  let inside = usual.mode === 'lead' ? 'lead' : usual.orchestrator
  const o = f.orchestrator
  if (o === false) inside = null
  else if (o === true) inside = { model: top.model, effort: top.effort, prompt: top.prompt, permissionMode: top.permissionMode, skills: top.skills }
  else if (o === 'lead') inside = 'lead'
  else if (isMap(o)) {
    const text = (key) => (typeof o[key] === 'string' ? o[key] : top[key])
    // a list of texts, trimmed, as atelier reads it; anything else keeps the top-level one
    const skills = Array.isArray(o.skills) && o.skills.every((item) => typeof item === 'string') ? o.skills.map((item) => item.trim()).filter((item) => item !== '') : top.skills
    inside = { model: text('model'), effort: EFFORTS.includes(o.effort) ? o.effort : top.effort, prompt: text('prompt'), permissionMode: top.permissionMode, skills }
  }
  let command = usual.mode === 'command', run = usual.run
  if (typeof f.run === 'string') { command = true; run = f.run.trim() }
  let sendsBack = usual.sendsBack, written = false
  if (f.sends_back === false) sendsBack = null
  else if (isMap(f.sends_back)) {
    const sb = f.sends_back, was = usual.sendsBack || {}
    sendsBack = {
      to: typeof sb.to === 'string' ? sb.to.trim() : was.to || '',
      rounds: isRounds(sb.rounds) ? sb.rounds : was.rounds || 1,
      then: THENS.includes(sb.then) ? sb.then : was.then || 'continue',
    }
    written = true
  }
  let decisions = usual.decisions
  if (f.decisions === false) decisions = null
  else if (f.decisions === 'end' || f.decisions === 'now') decisions = f.decisions
  const problem = name === 'design' && (inside !== 'lead' || command) ? 'design is the lead’s, your own session: neither an orchestrator nor a command.'
    : inside === 'lead' && name !== 'design' ? 'Only design is the lead’s.'
    : command && inside !== null ? 'An orchestrator and a command together: a command stage has no agent.'
    : command && run === '' && name !== 'tests' ? 'A command stage needs its command.'
    : sendsBack && sendsBack.to === '' ? 'Sends back needs the stage it sends back to.'
    : ''
  return {
    name, isBuiltin: isBuiltinStage(name),
    description: typeof f.description === 'string' ? f.description : usual.description,
    mode: inside === 'lead' ? 'lead' : command ? 'command' : inside === null ? 'parallel' : 'orchestrated',
    orchestrator: inside === 'lead' || inside === null || command ? null : inside,
    run: command ? run : '',
    sendsBack, decisions, sendsBackWritten: written, problem,
  }
}

/**
 * Where each stage of a list sends back, as atelier reads it: to a stage
 * placed before it that is not the lead's. A built-in's usual sends_back with
 * nowhere to go is dropped (review alone after design); one the file writes
 * stays, with sendsBackProblem saying why atelier refuses it.
 */
export function placeSendsBack(list) {
  return list.map((s, k) => {
    if (!s.sendsBack || !s.sendsBack.to) return { ...s, sendsBackProblem: '' }
    const target = list.slice(0, k).find((x) => x.name === s.sendsBack.to)
    if (target && target.mode !== 'lead') return { ...s, sendsBackProblem: '' }
    if (!s.sendsBackWritten) return { ...s, sendsBack: null, sendsBackProblem: '' }
    return { ...s, sendsBackProblem: target ? s.sendsBack.to + ' is the lead’s: a stage sends back to a stage of the run.' : s.sendsBack.to + ' is not a stage placed before ' + s.name + '.' }
  })
}

/**
 * The stages the editor works on and the graph draws: raw's list read as
 * atelier reads it (what the person just did, even while atelier refuses
 * it), else the effective ones.
 */
export function workingStages(raw, ctx) {
  const listed = rawStages(raw)
  if (!listed) return placeSendsBack(ctx.stages.map((s) => ({ ...s, sendsBackWritten: false, problem: '' })))
  return placeSendsBack(listed.map((entry) => stageFromRaw(entry, ctx)).filter((s) => s.name !== ''))
}

/** A built-in stage with nothing of its own set is written as its bare name. */
function compactEntry(entry) {
  if (!isMap(entry) || !isBuiltinStage(entry.name)) return entry
  return Object.keys(entry).some((key) => key !== 'name') ? entry : entry.name
}

const readsAs = (entry, ctx) => {
  const { sendsBackWritten, ...stage } = stageFromRaw(entry, ctx)
  return JSON.stringify(stage)
}

/**
 * An entry with only what changes how atelier reads it: a key that gives the
 * stage's usual setting goes (orchestrator: true on build, sends_back: false
 * on a stage of one's own...), and a built-in stage left with nothing is its
 * bare name. An orchestrator's own settings are kept as written.
 */
export function normalEntry(entry, ctx) {
  if (!isMap(entry)) return entry
  let out = { ...entry }
  if (isMap(out.orchestrator) && Object.keys(out.orchestrator).length === 0) out.orchestrator = true
  const full = readsAs(out, ctx)
  for (const key of Object.keys(out)) {
    if (key === 'name' || (key === 'orchestrator' && isMap(out.orchestrator))) continue
    const rest = { ...out }
    delete rest[key]
    if (readsAs(rest, ctx) === full) out = rest
  }
  return compactEntry(out)
}

/** The entry that gives this stage (an effective one), with only what differs from its usual settings. */
export function entryOf(st, ctx) {
  const top = topOf(ctx), e = { name: st.name, description: st.description }
  if (st.mode === 'lead') e.orchestrator = 'lead'
  else if (st.mode === 'command') { e.orchestrator = false; e.run = st.run }
  else if (st.mode === 'parallel') e.orchestrator = false
  else {
    const o = {}
    for (const key of ['model', 'effort', 'prompt', 'skills']) if (st.orchestrator && JSON.stringify(st.orchestrator[key]) !== JSON.stringify(top[key])) o[key] = st.orchestrator[key]
    e.orchestrator = Object.keys(o).length ? o : true
  }
  e.sends_back = st.sendsBack ? { to: st.sendsBack.to, rounds: st.sendsBack.rounds, then: st.sendsBack.then } : false
  e.decisions = st.decisions || false
  return normalEntry(e, ctx)
}

/**
 * The list raw.stages is to hold: raw's own when it has one, else the
 * effective stages with only what differs from their usual settings.
 */
export function stageList(raw, ctx) {
  const listed = rawStages(raw)
  if (listed) return clone(listed)
  return ctx.stages.map((s) => entryOf(s, ctx))
}

/** raw with this list of stages: no key at all when it is the default one (design, build, tests, review, nothing set). */
export function writeStageList(raw, list) {
  const out = list.map(compactEntry)
  const base = isMap(raw) ? raw : {}
  if (same(out, BUILTIN_STAGES)) return unsetIn(base, ['stages'])
  if (own(base, 'stages') || !own(base, 'teams')) return setIn(base, ['stages'], out)
  // a new key: before the teams, whose stages it names
  const next = {}
  for (const key of Object.keys(base)) {
    if (key === 'teams') next.stages = out
    next[key] = base[key]
  }
  return next
}

/** raw's entry of a stage, or undefined. */
export const stageEntry = (raw, name) => (rawStages(raw) || []).find((x) => entryName(x) === name)

/** Whether raw's list sets this key of this stage. */
export function stageFieldSet(raw, name, key) {
  const entry = stageEntry(raw, name)
  return isMap(entry) && own(entry, key)
}

/** raw with one stage's entry changed by fn, then written with only what changes how atelier reads it. */
export function editStage(raw, ctx, name, fn) {
  const list = stageList(raw, ctx)
  const k = indexOfStage(list, name)
  if (k < 0) return raw
  list[k] = normalEntry(fn(isMap(list[k]) ? { ...list[k] } : { name }), ctx)
  return writeStageList(raw, list)
}

export const setStageField = (raw, ctx, name, key, value) => editStage(raw, ctx, name, (e) => ({ ...e, [key]: value }))

export function unsetStageField(raw, ctx, name, key) {
  if (!stageFieldSet(raw, name, key)) return raw
  return editStage(raw, ctx, name, (e) => { const out = { ...e }; delete out[key]; return out })
}

/**
 * How a stage works: every team at once (parallel), an orchestrator that
 * splits the work (orchestrated), or a command. The design lead's stage and
 * the built-in tests (always a command) keep theirs: the page does not offer it.
 */
export function setStageMode(raw, ctx, name, mode) {
  return editStage(raw, ctx, name, (e) => {
    const out = { ...e }
    if (mode === 'command') {
      out.orchestrator = false
      out.run = typeof e.run === 'string' ? e.run : ''
    } else {
      delete out.run
      out.orchestrator = mode === 'orchestrated' ? (isMap(e.orchestrator) ? e.orchestrator : true) : false
    }
    return out
  })
}

/** Whether raw sets this key (model, effort, prompt, skills) of a stage's orchestrator. */
export function stageOrchSet(raw, name, key) {
  const entry = stageEntry(raw, name)
  return isMap(entry) && isMap(entry.orchestrator) && own(entry.orchestrator, key)
}

/** One setting of a stage's orchestrator, over the top-level orchestrator's; undefined takes it out. */
export function setStageOrch(raw, ctx, name, key, value) {
  return editStage(raw, ctx, name, (e) => {
    const o = isMap(e.orchestrator) ? { ...e.orchestrator } : {}
    if (value === undefined) delete o[key]
    else o[key] = value
    return { ...e, orchestrator: Object.keys(o).length ? o : true }
  })
}

/** What a stage sends back: {to, rounds, then}, or null for nothing (false in the file when the stage's usual setting sends back). */
export const setSendsBack = (raw, ctx, name, value) =>
  setStageField(raw, ctx, name, 'sends_back', value ? { to: value.to, rounds: value.rounds, then: value.then } : false)

/** What a stage keeps for the person's decision: end, now, or null for nothing. */
export const setDecisions = (raw, ctx, name, value) => setStageField(raw, ctx, name, 'decisions', value || false)

/** The stages a stage may send back to: those placed before it, but the lead's. */
export function sendsBackTargets(stages, name) {
  const k = stages.findIndex((s) => s.name === name)
  return k < 0 ? [] : stages.slice(0, k).filter((s) => s.mode !== 'lead').map((s) => s.name)
}

/** Why a stage cannot take this name, or '' when it can. */
export function stageNameProblem(name, taken) {
  if (name === '') return 'A stage needs a name.'
  if (!TEAM_NAME.test(name)) return 'A stage’s name is lower-case letters, digits, - and _, starts with a letter, and has 40 characters at most.'
  if (STAGE_TAKEN.includes(name)) return name + ' is a name atelier gives its own parts: ' + STAGE_TAKEN.join(', ') + ' are taken.'
  if (isBuiltinStage(name)) return name + ' is the name of a built-in stage.'
  if (taken.includes(name)) return 'There is already a stage named ' + name + '.'
  return ''
}

/** The name of a new stage: qa when it is free, else stage-1, stage-2… */
export function freeStageName(taken) {
  if (!taken.includes('qa')) return 'qa'
  let k = 1
  while (taken.includes('stage-' + k)) k += 1
  return 'stage-' + k
}

/** A stage of one's own, last in the list, with a name and nothing else: it only hands over. The person then drags it to its place. */
export function addStage(raw, ctx, name) {
  const list = stageList(raw, ctx)
  if (indexOfStage(list, name) >= 0) return raw
  list.push({ name })
  return writeStageList(raw, list)
}

/** A built-in stage back in the list: design first, the one stage that does not move; any other last, to be dragged. */
export function addBuiltinStage(raw, ctx, name) {
  const list = stageList(raw, ctx)
  if (!isBuiltinStage(name) || indexOfStage(list, name) >= 0) return raw
  if (name === 'design') list.unshift('design')
  else list.push(name)
  return writeStageList(raw, list)
}

/** The teams of raw that sit in a stage. */
export function teamsIn(raw, name) {
  const teams = teamsOf(raw)
  return Object.keys(teams).filter((team) => isMap(teams[team]) && teams[team].stage === name)
}

/** The stages of raw's list that write a sends_back to this one. */
export function sendersTo(raw, name) {
  return (rawStages(raw) || []).filter((e) => isMap(e) && isMap(e.sends_back) && e.sends_back.to === name).map(entryName)
}

/** A stage of one's own renamed: the teams of raw in it, and the sends_back of raw that name it, follow. */
export function renameStage(raw, ctx, from, to) {
  if (from === to || isBuiltinStage(from)) return raw
  const list = stageList(raw, ctx)
  const k = indexOfStage(list, from)
  if (k < 0) return raw
  const renamed = list.map((e, j) => (j === k ? { ...e, name: to } : isMap(e) && isMap(e.sends_back) && e.sends_back.to === from ? { ...e, sends_back: { ...e.sends_back, to } } : e))
  const out = writeStageList(raw, renamed)
  const moved = teamsIn(out, from)
  if (!moved.length) return out
  const teams = {}
  for (const name of Object.keys(out.teams)) teams[name] = moved.includes(name) ? { ...out.teams[name], stage: to } : out.teams[name]
  return { ...out, teams }
}

/** A stage one place earlier (delta -1) or later (+1); design is first and does not move, and nothing goes before it. */
export function moveStage(raw, ctx, name, delta) {
  const list = stageList(raw, ctx)
  const k = indexOfStage(list, name), j = k + delta
  if (k < 0 || j < 0 || j >= list.length || entryName(list[k]) === 'design' || entryName(list[j]) === 'design') return raw
  const entry = list[k]
  list[k] = list[j]
  list[j] = entry
  return writeStageList(raw, list)
}

/** A stage to the place `to` (from 0) among the stages after design; the others keep their order. */
export function moveStageTo(raw, ctx, name, to) {
  const list = stageList(raw, ctx)
  const k = indexOfStage(list, name)
  if (k < 0 || entryName(list[k]) === 'design') return raw
  const slots = list.map((e, j) => (entryName(e) !== 'design' ? j : -1)).filter((j) => j >= 0)
  const order = slots.map((j) => list[j])
  const from = slots.indexOf(k), at = Math.max(0, Math.min(to, order.length - 1))
  if (at === from) return raw
  order.splice(at, 0, order.splice(from, 1)[0])
  slots.forEach((j, n) => { list[j] = order[n] })
  return writeStageList(raw, list)
}

const slotWidth = (slots) => Math.min(...slots.map((x) => x.right - x.left))

/** Where a stage dragged by dx lands among the stages after design: slots are their frames with the gap after each, left to right. */
export function dropSlot(slots, name, dx) {
  const from = slots.findIndex((x) => x.name === name)
  if (from < 0) return -1
  const half = slotWidth(slots) / 2, x = slots[from].left + half + dx
  return slots.filter((o, j) => j !== from && o.left + half < x).length
}

/** Why a stage cannot be removed, or '' when it can; list, the stages there are, when known. */
export function stageRemoveProblem(raw, name, list) {
  if (Array.isArray(list) && list.length === 1 && list[0].name === name) return 'A workflow holds one stage at least: this is the last one.'
  const senders = sendersTo(raw, name)
  if (senders.length) return listed(senders) + (senders.length === 1 ? ' sends' : ' send') + ' back to it: point ' + (senders.length === 1 ? 'its' : 'their') + ' Sends back elsewhere first.'
  if (isBuiltinStage(name)) return ''
  const teams = teamsIn(raw, name)
  return teams.length ? 'Move or delete the teams in it first: ' + teams.join(', ') + '.' : ''
}

export function removeStage(raw, ctx, name) {
  if (stageRemoveProblem(raw, name)) return raw
  const list = stageList(raw, ctx)
  const k = indexOfStage(list, name)
  if (k < 0) return raw
  list.splice(k, 1)
  return writeStageList(raw, list)
}

/** Names as a sentence lists them: a, b and c. */
export const listed = (names) => (names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0] || '')

/** How a stage works, in a few words: the line under its name. */
export const HOW = { lead: 'the design lead, your session', orchestrated: 'an orchestrator splits the work', parallel: 'every team at once, same input', command: 'a command, no agent' }

/** Whether a run passes a stage over: it is neither the lead's nor a command, and no team is on at it. */
export const passedOver = (st, teams) => st.mode !== 'lead' && st.mode !== 'command' && !teams.some((t) => t.stage === st.name && t.max > 0 && !t.incomplete)

/** The line under a stage's name in its frame. */
export const stageLine = (st, passed) => (passed ? 'passed over: no team is on' : HOW[st.mode] || '')

// ---------------------------------------------------------------- the graph

// WF a frame's width, WC a card's, PAD the frame's margin around its cards,
// HEAD the room of its title, G the gap between two frames, WY You's width,
// LANE the distance between two arrows that go back (or to You) side by side.
export const GEOM = { WF: 232, WC: 184, PAD: 24, HN: 56, HG: 44, GV: 14, HEAD: 82, FOOT: 20, FH_MIN: 210, G: 104, X0: 28, WY: 120, LANE: 46, ADD_W: 132, ADD_H: 34 }
export const SYS_IDS = ['spec', 'lead', 'done']

/**
 * Where everything sits: You, then a frame per stage in the list's order,
 * then You again. A frame holds who works in it (the lead's card, its
 * orchestrator's, or its command), its teams and "Add a team". With no stage
 * of the lead's, the lead stands alone after You. The arrows back run over
 * the frames, one lane each, the shortest lowest; the arrows to You for a
 * decision run under them, the nearest to You highest.
 */
export function layoutGraph(stages, teams) {
  const { WF, WC, PAD, HN, HG, GV, HEAD, FOOT, FH_MIN, G, X0, WY, LANE, ADD_W, ADD_H } = GEOM
  const leadAlone = !stages.some((s) => s.mode === 'lead')
  const frames = stages.map((st) => {
    const items = []
    if (st.mode === 'lead') items.push({ id: 'lead', sys: true })
    else if (st.mode === 'orchestrated') items.push({ id: 'o:' + st.name, orch: st.name })
    else if (st.mode === 'command') items.push({ id: 'c:' + st.name, command: st.name })
    if (st.mode !== 'command') {
      for (const t of teams) if (t.stage === st.name) items.push(t)
      items.push({ id: 'g-' + st.name, ghost: st.name })
    }
    const on = teams.filter((t) => t.stage === st.name && t.max > 0 && !t.incomplete)
    return { stage: st, items, passed: passedOver(st, teams), writes: on.some(writes) }
  })
  const hOf = (n) => (n.ghost ? HG : HN)
  const inner = (f) => f.items.reduce((h, n) => h + hOf(n), 0) + Math.max(0, f.items.length - 1) * GV
  const FH = Math.max(FH_MIN, ...frames.map((f) => HEAD + inner(f) + FOOT))

  // the arrows back; each lane sits above every lane of an arrow it spans, so that none crosses another's way down
  const index = (name) => stages.findIndex((s) => s.name === name)
  const backs = []
  stages.forEach((s, k) => {
    if (!s.sendsBack || s.sendsBackProblem) return
    const j = index(s.sendsBack.to)
    if (j >= 0 && j < k && stages[j].mode !== 'lead') backs.push({ from: k, to: j, stage: s })
  })
  const order = backs.slice().sort((a, b) => a.from - a.to - (b.from - b.to) || a.from - b.from)
  for (const b of order) {
    const under = order.filter((o) => o !== b && o.lane !== undefined && o.to < b.from && b.to < o.from)
    b.lane = under.length ? Math.max(...under.map((o) => o.lane)) + 1 : 0
  }
  const lanes = backs.length ? Math.max(...backs.map((b) => b.lane)) + 1 : 0
  const top = lanes ? 40 + lanes * LANE : 24
  const handY = top + FH / 2, rowY = handY - HN / 2

  const box = {}, frameBox = {}
  let x = X0
  box.spec = { x, y: rowY, w: WY, h: HN }
  x += WY + G
  if (leadAlone) { box.lead = { x, y: rowY, w: WC, h: HN }; x += WC + G }
  for (const f of frames) {
    Object.assign(f, { x, y: top, w: WF, h: FH })
    frameBox['s:' + f.stage.name] = { x, y: top, w: WF, h: FH }
    let y = top + HEAD
    for (const n of f.items) { box[n.id] = { x: x + PAD, y, w: WC, h: hOf(n) }; y += hOf(n) + GV }
    x += WF + G
  }
  box.done = { x, y: rowY, w: WY, h: HN }
  const lastRight = frames.length ? frames[frames.length - 1].x + WF : box.lead.x + WC
  // "Add a stage": in the corner after the last frame, above the arrow to You
  box['add-stage'] = { x: lastRight + 16, y: top, w: ADD_W, h: ADD_H }

  // an arrow back leaves the left of its frame's top and lands at the right of its target's, the farthest sender leftmost
  const cx = (k) => frames[k].x + WF / 2
  for (const b of backs) { b.y = top - 40 - b.lane * LANE; b.x1 = cx(b.from) - 16 }
  frames.forEach((f, j) => {
    const into = backs.filter((b) => b.to === j).sort((a, b) => b.from - a.from)
    const step = into.length > 1 ? Math.min(22, (WF / 2 - 40) / (into.length - 1)) : 0
    into.forEach((b, i) => { b.x2 = cx(j) + 16 + i * step })
  })
  // the arrows to You for a decision: the nearest stage runs highest and lands leftmost
  const decides = []
  stages.forEach((s, k) => { if (s.decisions) decides.push({ from: k, stage: s }) })
  decides.sort((a, b) => b.from - a.from)
  const bottom = top + FH
  decides.forEach((d, i) => {
    const n = decides.length, step = n > 1 ? Math.min(20, (WY - 48) / (n - 1)) : 0
    Object.assign(d, { lane: i, y: bottom + 36 + i * LANE, x1: cx(d.from), x2: n > 1 ? box.done.x + 24 + i * step : box.done.x + WY / 2 })
  })
  const lowest = decides.length ? decides[decides.length - 1].y + 10 : bottom
  return {
    frames, box, frameBox, backs, decides, leadAlone, handY, top, FH,
    boardW: Math.max(box.done.x + WY, box['add-stage'].x + ADD_W) + 28, boardH: lowest + 36,
  }
}

const roundsText = (n) => n + (n === 1 ? ' round' : ' rounds')
// what a stage does once its rounds are used, as the mark over its arrow back shows it: it comes to the person, goes on, or stops
const THEN_ICON = { ask: 'person', continue: 'forward', stop: 'stop' }
const THEN_WHAT = { continue: 'the run goes on, and what is left goes in the final report', stop: 'the run stops', ask: 'the lead asks you: retry, continue or stop' }

/**
 * What goes from what, in a run: a hand-over from each to the next, an arrow
 * back where a stage declares sends_back, an arrow to You where it keeps
 * decisions. Nothing else: a stage that declares nothing only hands over.
 */
export function flowEdges(L) {
  const E = []
  const ids = ['spec'].concat(L.leadAlone ? ['lead'] : [], L.frames.map((f) => 's:' + f.stage.name), ['done'])
  const frameOf = (id) => L.frames.find((f) => 's:' + f.stage.name === id)
  const onlyLead = L.frames.every((f) => f.stage.mode === 'lead')
  for (let k = 0; k + 1 < ids.length; k++) {
    const from = ids[k], to = ids[k + 1], f = frameOf(from), st = f && f.stage
    const isLead = from === 'lead' || (st && st.mode === 'lead')
    const label = from === 'spec' ? 'request' : isLead ? 'spec' : st.mode === 'command' ? 'pass' : f.writes ? 'change' : 'report'
    const what = from === 'spec' ? 'what you want built'
      : isLead ? (to === 'done' && onlyLead ? 'the approved spec: the workflow ends at design' : 'the approved spec')
      : to === 'done' ? 'one message, through the lead: each stage’s report in short, what was sent back, what is left to fix and what was kept for you'
      : st.mode === 'command' ? 'the spec and the reports so far, once its command passes'
      : 'the spec and the reports so far, ' + st.name + '’s with them'
    E.push({ from, to, kind: 'hand', label, what })
  }
  for (const b of L.backs) {
    const s = b.stage, sb = s.sendsBack, command = s.mode === 'command'
    E.push({
      from: 's:' + s.name, to: 's:' + sb.to, kind: 'back', x1: b.x1, x2: b.x2, y: b.y,
      label: (command ? 'fails' : 'to fix') + ' · ' + roundsText(sb.rounds) + ' · then ' + sb.then, then: sb.then,
      what: (command ? 'what failed, the end of its output' : 'what its teams ask to fix') + ', ' + roundsText(sb.rounds) + ' at most; then ' + THEN_WHAT[sb.then],
    })
  }
  for (const d of L.decides) {
    const now = d.stage.decisions === 'now'
    E.push({
      from: 's:' + d.stage.name, to: 'done', kind: 'decide', x1: d.x1, x2: d.x2, y: d.y,
      label: now ? 'to decide · now' : 'to decide · at the end',
      what: now ? 'what takes your decision, as a question: the run waits for your answer' : 'what takes your decision, kept for the run’s last message',
    })
  }
  return E
}

/** The paths of the edges and where their labels sit; lit, the id the selection lights the edges of. */
export function routeEdges(E, L, lit) {
  const edges = [], labels = []
  const rect = (id) => L.frameBox[id] || L.box[id]
  const R = 10
  for (const e of E) {
    const a = rect(e.from), b = rect(e.to)
    if (!a || !b) continue
    const on = !!lit && (e.from === lit || e.to === lit)
    let d, head, lx, ly, stroke, dash = 'none'
    if (e.kind === 'back') {
      const { x1, x2, y } = e, t = L.top
      d = 'M' + x1 + ' ' + t + ' L' + x1 + ' ' + (y + R) + ' Q' + x1 + ' ' + y + ' ' + (x1 - R) + ' ' + y + ' L' + (x2 + R) + ' ' + y + ' Q' + x2 + ' ' + y + ' ' + x2 + ' ' + (y + R) + ' L' + x2 + ' ' + (t - 2)
      head = 'M' + (x2 - 5) + ' ' + (t - 10) + ' L' + x2 + ' ' + t + ' L' + (x2 + 5) + ' ' + (t - 10) + ' Z'
      lx = (x1 + x2) / 2; ly = y; stroke = 'var(--fail)'; dash = '6 5'
    } else if (e.kind === 'decide') {
      const { x1, x2, y } = e, y1 = a.y + a.h, y2 = b.y + b.h
      d = 'M' + x1 + ' ' + y1 + ' L' + x1 + ' ' + (y - R) + ' Q' + x1 + ' ' + y + ' ' + (x1 + R) + ' ' + y + ' L' + (x2 - R) + ' ' + y + ' Q' + x2 + ' ' + y + ' ' + x2 + ' ' + (y - R) + ' L' + x2 + ' ' + (y2 + 2)
      head = 'M' + (x2 - 5) + ' ' + (y2 + 10) + ' L' + x2 + ' ' + y2 + ' L' + (x2 + 5) + ' ' + (y2 + 10) + ' Z'
      lx = (x1 + x2) / 2; ly = y; stroke = 'var(--decide)'; dash = '6 5'
    } else {
      const x1 = a.x + a.w, x2 = b.x, y = L.handY
      d = 'M' + x1 + ' ' + y + ' L' + (x2 - 2) + ' ' + y
      head = 'M' + (x2 - 10) + ' ' + (y - 5) + ' L' + x2 + ' ' + y + ' L' + (x2 - 10) + ' ' + (y + 5) + ' Z'
      lx = (x1 + x2) / 2; ly = y; stroke = on ? 'var(--ink)' : 'var(--edge)'
    }
    edges.push({ d, head, stroke, width: on ? 2.4 : 1.6, dash })
    const tone = e.kind === 'back' ? 'var(--fail)' : e.kind === 'decide' ? 'var(--decide)' : null
    if (e.label) labels.push({ x: lx, y: ly, text: e.label, border: tone || 'var(--line)', ink: tone || 'var(--mute)', ...(e.kind === 'back' && e.then ? { mark: e.then } : {}) })
  }
  return { edges, labels }
}

/** The room a label takes, as the page draws it (12px text in a pill, its mark just above when it has one), measured generously. */
export const labelBox = (l) => { const w = 18 + 7 * l.text.length, up = l.mark ? 22 : 0; return { x: l.x - w / 2, y: l.y - 10 - up, w, h: 20 + up } }

// ---------------------------------------------------------------- markdown

// What the editor of a prompt needs of markdown, as pure functions: a text cut
// into the spans its highlight draws behind the textarea (each character kept,
// in its place), the text parsed into blocks for its preview, and the edits of
// its toolbar and keys, each from (text, start, end), the selection, to
// { text, start, end }.

const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const HEADING = /^ {0,3}#{1,6}(?:[ \t]+|$)/
const QUOTE = /^ {0,3}>[ \t]?/
const ITEM = /^([ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]+|$)(\[[ xX]\][ \t]+)?/
const BULLET = /^([ \t]*)[-*+][ \t]+/
const NUMBER = /^([ \t]*)\d{1,9}[.)][ \t]+/
const PUNCT = /[!-\/:-@[-`{-~]/

/** A fence that opens a code block (a run of backticks takes none in what follows it), or null. */
const fenceOf = (line) => { const m = FENCE.exec(line); return m && !(m[2][0] === '`' && m[3].includes('`')) ? m : null }
const closesFence = (line, mark) => { const m = CLOSE_FENCE.exec(line); return !!m && m[1][0] === mark[0] && m[1].length >= mark.length }
const widthOf = (lead) => lead.replace(/\t/g, '    ').length
const leadOf = (line) => widthOf(/^[ \t]*/.exec(line)[0])

/** A list item's line: its indent, whether it is numbered and from what, and where its text starts; null for any other line. */
export function listItem(line) {
  const m = HR.test(line) ? null : ITEM.exec(line)
  return m ? { indent: widthOf(m[1]), ordered: m[3] !== undefined, start: m[3] === undefined ? 1 : Number(m[3]), content: m[0].length - (m[6] || '').length } : null
}

/** Where the run of ch that starts at i ends. */
const runEnd = (src, i, ch) => { let j = i; while (src[j] === ch) j++; return j }

/** Where the code span that a run of backticks opens at i ends, after its closing run; -1 when nothing closes it. */
function codeEnd(src, i) {
  const n = runEnd(src, i, '`') - i
  let j = i + n
  while (j < src.length) {
    if (src[j] !== '`') { j++; continue }
    const k = runEnd(src, j, '`')
    if (k - j === n) return k
    j = k
  }
  return -1
}

/** Where an emphasis of mark (*, **, _ or __) that opens at i closes: the index of its closing mark, or -1. */
function closeOf(src, i, mark) {
  const ch = mark[0], n = mark.length
  let j = i + n
  while (j < src.length) {
    const c = src[j]
    if (c === '\\') { j += 2; continue }
    if (c === '`') { const k = codeEnd(src, j); j = k < 0 ? runEnd(src, j, '`') : k; continue }
    if (c !== ch) { j++; continue }
    // a run that closes follows something other than a space, and _ closes only at the end of a word;
    // ** closes on the last two of its run, * on the last one of a run of odd length
    const k = runEnd(src, j, ch), at = n === 2 ? (k - j >= 2 ? k - 2 : -1) : (k - j) % 2 === 1 ? k - 1 : -1
    if (at > i + n && /\S/.test(src[j - 1]) && !(ch === '_' && /[A-Za-z0-9]/.test(src[k] || ''))) return at
    j = k
  }
  return -1
}

/** The link that opens at i, [label](url), or null. */
function linkAt(src, i) {
  let depth = 0, j = i
  for (; j < src.length; j++) {
    const c = src[j]
    if (c === '\\') { j++; continue }
    if (c === '`') { const k = codeEnd(src, j); j = (k < 0 ? runEnd(src, j, '`') : k) - 1; continue }
    if (c === '[') depth++
    else if (c === ']' && --depth === 0) break
  }
  const m = j < src.length ? /^\(([^\s()]*)\)/.exec(src.slice(j + 1)) : null
  return m ? { label: src.slice(i + 1, j), url: m[1], end: j + 1 + m[0].length } : null
}

/**
 * A line of markdown as inline nodes: text (its source and what it reads,
 * escapes undone), code, strong and em (their mark and their nodes), link
 * (its label's nodes and its url), auto (<https://…>). Each keeps the source
 * it was read from: srcOf gives the line back.
 */
export function inline(src) {
  const out = []
  let raw = '', text = ''
  const flush = () => { if (raw !== '') out.push({ t: 'text', src: raw, text }); raw = ''; text = '' }
  const plain = (s, value = s) => { raw += s; text += value }
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === '\\' && PUNCT.test(src[i + 1] || '')) { plain(c + src[i + 1], src[i + 1]); i += 2; continue }
    if (c === '`') {
      const n = runEnd(src, i, '`') - i, k = codeEnd(src, i)
      if (k < 0) { plain(src.slice(i, i + n)); i += n; continue }
      flush(); out.push({ t: 'code', mark: src.slice(i, i + n), text: src.slice(i + n, k - n) }); i = k; continue
    }
    if (c === '[') {
      const link = linkAt(src, i)
      if (link) { flush(); out.push({ t: 'link', kids: inline(link.label), url: link.url }); i = link.end; continue }
    }
    if (c === '<') {
      const m = /^<(https?:\/\/[^\s<>]+)>/i.exec(src.slice(i))
      if (m) { flush(); out.push({ t: 'auto', url: m[1] }); i += m[0].length; continue }
    }
    if (c === '*' || c === '_') {
      const r = runEnd(src, i, c) - i, mark = r >= 2 ? c + c : c
      const opens = /\S/.test(src[i + mark.length] || '') && !(c === '_' && /[A-Za-z0-9]/.test(src[i - 1] || ''))
      const at = opens ? closeOf(src, i, mark) : -1
      if (at > 0) { flush(); out.push({ t: mark.length === 2 ? 'strong' : 'em', mark, kids: inline(src.slice(i + mark.length, at)) }); i = at + mark.length; continue }
      plain(src.slice(i, i + r)); i += r; continue
    }
    plain(c); i++
  }
  flush()
  return out
}

/** The source inline nodes were read from. */
export const srcOf = (nodes) => nodes.map((n) => (n.t === 'text' ? n.src : n.t === 'code' ? n.mark + n.text + n.mark : n.t === 'link' ? '[' + srcOf(n.kids) + '](' + n.url + ')' : n.t === 'auto' ? '<' + n.url + '>' : n.mark + srcOf(n.kids) + n.mark)).join('')

/** The spans of inline nodes as the highlight draws them, [class, source], under cls. */
function spansOf(nodes, cls, out) {
  for (const n of nodes) {
    if (n.t === 'text') out.push([cls, n.src])
    else if (n.t === 'code') out.push([cls + ' md-c md-m', n.mark], [cls + ' md-c', n.text], [cls + ' md-c md-m', n.mark])
    else if (n.t === 'link') { out.push([cls + ' md-m', '[']); spansOf(n.kids, cls + ' md-a', out); out.push([cls + ' md-m', ']('], [cls + ' md-u', n.url], [cls + ' md-m', ')']) }
    else if (n.t === 'auto') out.push([cls + ' md-u', '<' + n.url + '>'])
    else { const k = cls + (n.t === 'strong' ? ' md-b' : ' md-i'); out.push([k + ' md-m', n.mark]); spansOf(n.kids, k, out); out.push([k + ' md-m', n.mark]) }
  }
  return out
}

/** A line's spans: the empty ones dropped, those of one class side by side made one. */
const tidy = (spans) => spans.reduce((out, [cls, s]) => {
  const c = cls.trim(), last = out[out.length - 1]
  if (s === '') return out
  if (last && last[0] === c) last[1] += s
  else out.push([c, s])
  return out
}, [])

/**
 * A text cut into the spans its highlight draws, line by line: [class, text],
 * '' the class of plain text. Its headings, emphasis, code (spans, fences and
 * what they hold), list markers, quotes and links. Joined with a newline
 * between lines, the spans give the text back, character for character.
 */
export function highlight(text) {
  let fence = null
  return String(text).split('\n').map((line) => {
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null
      return tidy([[fence === null ? 'md-f' : 'md-cb', line]])
    }
    const f = fenceOf(line)
    if (f) { fence = f[2]; return tidy([['md-f', line]]) }
    if (HR.test(line)) return tidy([['md-hr', line]])
    const h = HEADING.exec(line)
    if (h) return tidy([['md-h md-m', h[0]]].concat(spansOf(inline(line.slice(h[0].length)), 'md-h', [])))
    const q = QUOTE.exec(line)
    if (q) return tidy([['md-q md-m', q[0]]].concat(spansOf(inline(line.slice(q[0].length)), 'md-q', [])))
    const m = ITEM.exec(line)
    if (m) return tidy([['', m[1]], ['md-l', m[2]], ['', m[5]], ['md-l', m[6] || '']].concat(spansOf(inline(line.slice(m[0].length)), '', [])))
    return tidy(spansOf(inline(line), '', []))
  })
}

/** Whether a line starts a block, and so ends a paragraph. */
const startsBlock = (line) => fenceOf(line) !== null || HR.test(line) || HEADING.test(line) || QUOTE.test(line) || listItem(line) !== null

/**
 * A markdown text as blocks, for the preview: h (level, kids), p (lines, each
 * inline nodes: a line break is kept), code (lang, text), quote (blocks), list
 * (ordered, start, items: each { blocks }) and hr. A line not indented under a
 * list item ends the list, as a prompt reads.
 */
export const parseMarkdown = (text) => blocksOf(String(text).replace(/\r\n?/g, '\n').split('\n'))

function blocksOf(lines) {
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.trim() === '') { i++; continue }
    const f = fenceOf(line)
    if (f) {
      const body = [], indent = new RegExp('^ {0,' + f[1].length + '}')
      for (i++; i < lines.length && !closesFence(lines[i], f[2]); i++) body.push(lines[i].replace(indent, ''))
      out.push({ t: 'code', lang: f[3].trim(), text: body.join('\n') })
      i++
      continue
    }
    if (HR.test(line)) { out.push({ t: 'hr' }); i++; continue }
    const h = HEADING.exec(line)
    if (h) {
      out.push({ t: 'h', level: h[0].replace(/[^#]/g, '').length, kids: inline(line.slice(h[0].length).replace(/[ \t]+#+[ \t]*$/, '').trim()) })
      i++
      continue
    }
    if (QUOTE.test(line)) {
      const inner = []
      for (; i < lines.length && QUOTE.test(lines[i]); i++) inner.push(lines[i].replace(QUOTE, ''))
      out.push({ t: 'quote', blocks: blocksOf(inner) })
      continue
    }
    if (listItem(line)) { const read = listOf(lines, i); out.push(read.block); i = read.next; continue }
    const para = []
    for (; i < lines.length && lines[i].trim() !== '' && (para.length === 0 || !startsBlock(lines[i])); i++) para.push(inline(lines[i].trim()))
    out.push({ t: 'p', lines: para })
  }
  return out
}

/** The list that starts at line i, and the line after it: its items, each the lines indented under it. */
function listOf(lines, i) {
  const first = listItem(lines[i]), items = []
  let k = i
  while (k < lines.length) {
    const item = listItem(lines[k])
    if (!item || item.ordered !== first.ordered || item.indent !== first.indent) break
    const body = [lines[k].slice(item.content)]
    for (k++; k < lines.length; k++) {
      if (lines[k].trim() === '') {
        let n = k
        while (n < lines.length && lines[n].trim() === '') n++
        if (n < lines.length && leadOf(lines[n]) > first.indent) { for (; k < n - 1; k++) body.push(''); body.push(''); continue }
        break
      }
      if (leadOf(lines[k]) <= first.indent) break
      body.push(lines[k].slice(Math.min(/^[ \t]*/.exec(lines[k])[0].length, item.content)))
    }
    items.push({ blocks: blocksOf(body) })
    // blank lines between two items of the list
    let n = k
    while (n < lines.length && lines[n].trim() === '') n++
    const next = n > k && n < lines.length ? listItem(lines[n]) : null
    if (next && next.ordered === first.ordered && next.indent === first.indent) k = n
  }
  return { block: { t: 'list', ordered: first.ordered, start: first.start, items }, next: k }
}

/** The lines a selection touches, from the start of its first to the end of its last; one that ends at the start of a line leaves that line out. */
export function lineRange(text, start, end) {
  const from = text.lastIndexOf('\n', start - 1) + 1
  const last = end > start && text[end - 1] === '\n' ? end - 1 : end
  const stop = text.indexOf('\n', Math.max(last, from))
  return { from, to: stop < 0 ? text.length : stop }
}

/**
 * The lines of a selection, each changed at its start: edit(line) gives how
 * much of it goes and what takes its place. A position keeps its place in
 * the text of its line; a selection of whole lines keeps them whole.
 */
function editLines(text, start, end, edit) {
  const { from, to } = lineRange(text, start, end)
  const lines = text.slice(from, to).split('\n'), edits = lines.map(edit)
  const out = lines.map((line, k) => edits[k][1] + line.slice(edits[k][0]))
  const next = text.slice(0, from) + out.join('\n') + text.slice(to)
  const place = (pos) => {
    if (pos > to) return pos + next.length - text.length
    let at = from, now = from
    for (let k = 0; k < lines.length; k++) {
      if (pos <= at + lines[k].length || k === lines.length - 1) return now + Math.max(0, pos - at - edits[k][0]) + edits[k][1].length
      at += lines[k].length + 1
      now += out[k].length + 1
    }
    return pos
  }
  const s = start !== end && start === from ? from : place(start)
  return { text: next, start: s, end: start === end ? s : place(end) }
}

/** Bold (**), italic (_) or code (`) around the selection, or taken off where it is already there; the spaces at its ends stay out. */
export function toggleWrap(text, start, end, mark) {
  let a = start, b = end
  while (a < b && /\s/.test(text[a])) a++
  while (b > a && /\s/.test(text[b - 1])) b--
  const n = mark.length
  if (a >= n && text.slice(a - n, a) === mark && text.slice(b, b + n) === mark && text[a - n - 1] !== mark[0] && text[b + n] !== mark[0]) {
    return { text: text.slice(0, a - n) + text.slice(a, b) + text.slice(b + n), start: a - n, end: b - n }
  }
  if (b - a >= 2 * n && text.slice(a, a + n) === mark && text.slice(b - n, b) === mark) {
    return { text: text.slice(0, a) + text.slice(a + n, b - n) + text.slice(b), start: a, end: b - 2 * n }
  }
  return { text: text.slice(0, a) + mark + text.slice(a, b) + mark + text.slice(b), start: a + n, end: b + n }
}

/** Code: backticks around a selection within a line, a fenced block around the lines of one that spans several (or the fences taken off). */
export function toggleCode(text, start, end) {
  if (!text.slice(start, end).includes('\n')) return toggleWrap(text, start, end, '`')
  const { from, to } = lineRange(text, start, end)
  const lines = text.slice(from, to).split('\n'), open = fenceOf(lines[0])
  if (lines.length > 2 && open && closesFence(lines[lines.length - 1], open[2])) {
    const inner = lines.slice(1, -1).join('\n')
    return { text: text.slice(0, from) + inner + text.slice(to), start: from, end: from + inner.length }
  }
  const body = lines.join('\n')
  return { text: text.slice(0, from) + '```\n' + body + '\n```' + text.slice(to), start: from + 4, end: from + 4 + body.length }
}

/** A heading: ## before each line of the selection, or the #s taken off where its first line is one. */
export function toggleHeading(text, start, end) {
  const { from, to } = lineRange(text, start, end)
  const lines = text.slice(from, to).split('\n'), on = HEADING.test(lines[0])
  return editLines(text, start, end, (line) => {
    const h = HEADING.exec(line)
    return on ? [h ? h[0].length : 0, ''] : lines.length > 1 && line.trim() === '' ? [0, ''] : [h ? h[0].length : 0, '## ']
  })
}

/** A bulleted or a numbered list: each line of the selection an item, or the markers taken off where every line is already one of that kind. */
export function toggleList(text, start, end, ordered) {
  const { from, to } = lineRange(text, start, end)
  const lines = text.slice(from, to).split('\n'), kind = ordered ? NUMBER : BULLET
  const filled = lines.filter((line) => line.trim() !== '')
  const on = filled.length > 0 && filled.every((line) => kind.test(line) && !HR.test(line))
  let n = 0
  return editLines(text, start, end, (line) => {
    if (lines.length > 1 && line.trim() === '') return [0, '']
    const m = HR.test(line) ? null : BULLET.exec(line) || NUMBER.exec(line), lead = /^[ \t]*/.exec(line)[0]
    if (on) return [m ? m[0].length : 0, m ? m[1] : '']
    n += 1
    return [m ? m[0].length : lead.length, lead + (ordered ? n + '. ' : '- ')]
  })
}

/** A link around the selection with its address selected, to be typed or pasted; a selected address becomes the link's, the caret in its label. */
export function insertLink(text, start, end) {
  const sel = text.slice(start, end)
  const put = (s, a, b) => ({ text: text.slice(0, start) + s + text.slice(end), start: start + a, end: start + b })
  if (/^https?:\/\/\S+$/i.test(sel)) return put('[](' + sel + ')', 1, 1)
  return sel === '' ? put('[](https://)', 1, 1) : put('[' + sel + '](https://)', sel.length + 3, sel.length + 11)
}

/** Enter on a list item: a new item after it, numbered one more; on an empty item, the list ends there. Null where Enter is a plain new line. */
export function continueList(text, start, end) {
  if (start !== end) return null
  const { from, to } = lineRange(text, start, start)
  const line = text.slice(from, to), m = HR.test(line) ? null : ITEM.exec(line)
  if (!m || m[5] === '' || start - from < m[0].length) return null
  if (line.slice(m[0].length).trim() === '') return { text: text.slice(0, from) + text.slice(to), start: from, end: from }
  const put = '\n' + m[1] + (m[3] === undefined ? m[2] : Number(m[3]) + 1 + m[4]) + m[5] + (m[6] ? '[ ] ' : '')
  return { text: text.slice(0, start) + put + text.slice(start), start: start + put.length, end: start + put.length }
}

/**
 * How far a line indents: as far as the text of the item above it at its
 * indent, so that it goes under that item; outdents: back to the item above
 * it at a smaller indent. Two spaces where there is none.
 */
function stepOf(text, from, outdent) {
  const above = text.slice(0, from).split('\n').slice(0, -1)
  const lead = leadOf(text.slice(from, lineRange(text, from, from).to))
  for (let k = above.length - 1; k >= 0; k--) {
    const line = above[k], item = listItem(line)
    if (line.trim() === '') continue
    if (!item) { if (leadOf(line) <= lead) break; continue }
    if (outdent && item.indent < lead) return lead - item.indent
    if (!outdent && item.indent === lead) return Math.max(2, item.content - /^[ \t]*/.exec(line)[0].length)
    if (!outdent && item.indent < lead) break
  }
  return outdent ? Math.min(2, Math.max(1, lead)) : 2
}

/** Tab on a list line or on several lines: indented (outdent: back); null anywhere else, where Tab moves the focus. */
export function indentLines(text, start, end, outdent) {
  const { from, to } = lineRange(text, start, end)
  const lines = text.slice(from, to).split('\n')
  if (lines.length === 1 && !listItem(lines[0])) return null
  const step = stepOf(text, from, outdent)
  return editLines(text, start, end, (line) => {
    if (!outdent) return [0, line.trim() === '' ? '' : ' '.repeat(step)]
    const lead = /^[ \t]*/.exec(line)[0]
    let cut = 0
    for (let w = 0; cut < lead.length && w < step; cut++) w += lead[cut] === '\t' ? 4 : 1
    return [cut, '']
  })
}

/** Whether a link's address is one the preview opens: http or https. */
export function isWebLink(url) {
  try { return ['http:', 'https:'].includes(new URL(url).protocol) } catch (e) { return false }
}

// ---------------------------------------------------------------- the page

const TOKEN = typeof location === 'undefined' ? '' : new URLSearchParams(location.search).get('t') || ''
const THEME_KEY = 'atelier-editor-theme'
const DOCK_KEY = 'atelier-editor-panel-height'
const DOCK_H = 280, DOCK_MIN = 120
// the panel's height: what the person dragged it to, kept within what the window leaves beside the graph
const dockFit = (h) => Math.round(Math.max(DOCK_MIN, Math.min(h, (typeof window === 'undefined' ? 900 : window.innerHeight) - 260)))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const str = (value) => (value === undefined || value === null ? '' : typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value))
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))
const wholeIn = (lo, hi) => (text) => (/^[0-9]+$/.test(text.trim()) && Number(text) >= lo && Number(text) <= hi ? '' : 'A whole number from ' + lo + ' to ' + hi + '.')
const listText = (value) => (Array.isArray(value) ? value.map(str).join(', ') : str(value))
const numText = (value) => str(value)
const toNumber = (text) => Number(text.trim())

/**
 * An input whose text may say more than the value it writes: a list being
 * typed (a trailing comma), a number not whole yet. It keeps its text while
 * the value it was given is the one that text gives.
 */
class DraftInput extends Component {
  constructor(props) {
    super(props)
    this.state = { text: props.format(props.value), prop: props.value }
  }
  static getDerivedStateFromProps(props, state) {
    if (same(props.value, state.prop)) return null
    if (!(props.check && props.check(state.text)) && same(props.value, props.parse(state.text))) return { prop: props.value }
    return { text: props.format(props.value), prop: props.value }
  }
  render({ id, mono, placeholder, parse, check, onValue, numeric }, { text }) {
    const problem = check ? check(text) : ''
    const input = (ev) => {
      const next = ev.target.value
      this.setState({ text: next })
      if (!(check && check(next))) onValue(parse(next))
    }
    return html`<input id=${id} class=${mono ? 'mono' : ''} value=${text} placeholder=${placeholder || ''} inputmode=${numeric ? 'numeric' : undefined} aria-invalid=${problem ? 'true' : 'false'} onInput=${input} />${problem ? html`<span class="warn">${problem}</span>` : null}`
  }
}

/** A team's name: checked as it is typed, renamed when the field is left or on Enter. */
class NameInput extends Component {
  constructor(props) {
    super(props)
    this.state = { text: props.name, prop: props.name }
  }
  static getDerivedStateFromProps(props, state) {
    return props.name === state.prop ? null : { text: props.name, prop: props.name }
  }
  render({ id, name, problemOf, onRename }, { text }) {
    const problem = text === name ? '' : problemOf(text)
    const apply = () => { if (text !== name && !problemOf(text)) onRename(text) }
    return html`<input id=${id} class="mono" value=${text} aria-invalid=${problem ? 'true' : 'false'} aria-describedby=${id + '-why'}
        onInput=${(ev) => this.setState({ text: ev.target.value })} onChange=${apply} onKeyDown=${(ev) => { if (ev.key === 'Enter') apply() }} />
      <span id=${id + '-why'} class=${problem ? 'warn' : 'hint'}>${problem || 'Applied on Enter or as you leave the field.'}</span>`
  }
}

/** The field that adds a glob to a team's paths. */
class AddGlob extends Component {
  constructor(props) {
    super(props)
    this.state = { text: '' }
  }
  render({ onAdd }, { text }) {
    const add = () => { const glob = text.trim(); if (glob === '') return; onAdd(glob); this.setState({ text: '' }) }
    return html`<div style="display: flex; align-items: flex-end; gap: 8px">
      <label class="lbl" style="flex: 1; min-width: 0">Add a glob<input id="t-path" class="mono" value=${text} placeholder="docs/**" onInput=${(ev) => this.setState({ text: ev.target.value })} onKeyDown=${(ev) => { if (ev.key === 'Enter') add() }} /></label>
      <button type="button" class="btn" onClick=${add}>Add</button>
    </div>`
  }
}

/** Inline nodes as the preview draws them: a link opens in a new tab when it is a web address, and is only shown otherwise. */
const inlineNodes = (nodes) => nodes.map((n) => {
  if (n.t === 'text') return n.text
  if (n.t === 'code') return html`<code>${/^ .*\S.* $/.test(n.text) ? n.text.slice(1, -1) : n.text}</code>`
  if (n.t === 'strong') return html`<strong>${inlineNodes(n.kids)}</strong>`
  if (n.t === 'em') return html`<em>${inlineNodes(n.kids)}</em>`
  const label = n.t === 'auto' || n.kids.length === 0 ? n.url : inlineNodes(n.kids)
  return isWebLink(n.url) ? html`<a href=${n.url} target="_blank" rel="noopener noreferrer">${label}</a>` : html`<span class="md-link" title=${n.url}>${label}</span>`
})

/** Blocks as the preview draws them, a heading two levels under the page's own. */
const mdNodes = (blocks) => blocks.map((b) => {
  if (b.t === 'h') return html`<${'h' + Math.min(6, b.level + 2)} class=${'md-h' + b.level}>${inlineNodes(b.kids)}<//>`
  if (b.t === 'p') return html`<p>${b.lines.map((line, k) => [k ? html`<br />` : null, inlineNodes(line)])}</p>`
  if (b.t === 'code') return html`<pre><code>${b.text}</code></pre>`
  if (b.t === 'quote') return html`<blockquote>${mdNodes(b.blocks)}</blockquote>`
  if (b.t === 'hr') return html`<hr />`
  const items = b.items.map((item) => html`<li>${mdNodes(item.blocks)}</li>`)
  return b.ordered ? html`<ol start=${b.start}>${items}</ol>` : html`<ul>${items}</ul>`
})

/** A text as the layer behind its textarea draws it: the same characters, in spans; an empty last line given its room. */
const highlightNodes = (text) => {
  const out = []
  highlight(text).forEach((spans, k) => {
    if (k) out.push('\n')
    for (const [cls, s] of spans) out.push(cls ? html`<span class=${cls}>${s}</span>` : s)
  })
  if (text === '' || text.endsWith('\n')) out.push(' ')
  return out
}

const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '') ? '⌘' : 'Ctrl+'
/** The toolbar of a prompt's editor: [icon, what it does, its key with Ctrl or ⌘, its edit]. */
const TOOLS = [
  ['heading', 'Heading', '', toggleHeading],
  ['bold', 'Bold', 'B', (t, a, b) => toggleWrap(t, a, b, '**')],
  ['italic', 'Italic', 'I', (t, a, b) => toggleWrap(t, a, b, '_')],
  ['code', 'Code', '', toggleCode],
  ['bullets', 'Bulleted list', '', (t, a, b) => toggleList(t, a, b, false)],
  ['numbers', 'Numbered list', '', (t, a, b) => toggleList(t, a, b, true)],
  ['link', 'Link', 'K', insertLink],
]
const KEYED = Object.fromEntries(TOOLS.filter((x) => x[2]).map((x) => [x[2].toLowerCase(), x[3]]))
const KEYS_HELP = 'Markdown. ' + MOD + 'B bold, ' + MOD + 'I italic, ' + MOD + 'K link; Enter continues a list. Tab indents a list line, or several lines; Escape then Tab leaves the field.'
const BEFORE = 'Written by atelier, before yours', AFTER = 'Written by atelier, after yours', ALONE = 'Written by atelier'

/** The view a prompt's editor opens in: the one last chosen, from one field to the next. */
let promptView = 'write'

/**
 * The editor of the person's part of a prompt, read as one document: what
 * atelier writes before it (read-only and quieter, its height bounded, shown
 * at its end, where the part follows), the part, what atelier writes after it.
 * The part is a textarea, for its undo, selection, spellcheck and
 * accessibility, over a layer that draws its markdown with the same text,
 * font and wrapping; it grows with its text. The toolbar and the keys edit it
 * through the browser's own insertion, which keeps the undo. Preview shows the
 * whole prompt formatted; expand opens the same editor over the window, the
 * whole prompt beside it.
 * Props: id (the textarea's), label, mark (gives the field's set-here mark),
 * value, onValue, placeholder, around ({ before, after, without }, or null),
 * note (said in place of what comes before, where no single prompt is around
 * the part), pending (the same, where atelier writes it once it takes what is
 * set), title (what the prompt is of, in the expanded editor).
 */
class PromptEditor extends Component {
  constructor(props) {
    super(props)
    this.state = { view: promptView, open: false, all: {}, over: {} }
    this.boxes = {}
    this.marks = {}
    this.ends = {}
    this.leave = false
  }

  componentDidMount() { this.settle() }

  componentDidUpdate(prev, was) {
    if (this.state.open && !was.open && this.dialog && !this.dialog.open) {
      this.dialog.showModal()
      const ta = this.full, from = this.ta
      if (ta) { ta.focus(); if (from) ta.setSelectionRange(from.selectionStart, from.selectionEnd) }
      if (this.side && this.mine) this.side.scrollTop = Math.max(0, this.mine.offsetTop - this.side.clientHeight / 3)
    }
    this.settle()
  }

  componentWillUnmount() { if (this.dialog && this.dialog.open) this.dialog.close() }

  /** After a render: whether each bounded box holds more than it shows; the one before the part shown at its end, where the part follows. */
  settle() {
    const over = {}
    for (const [key, el] of Object.entries(this.boxes)) {
      if (!el) continue
      over[key] = el.scrollHeight > el.clientHeight + 1
      if (key.includes('before') && this.ends[key] !== this.marks[key]) {
        this.ends[key] = this.marks[key]
        el.scrollTop = el.scrollHeight
      }
    }
    if (!same(over, this.state.over)) this.setState({ over })
  }

  /** An edit made through the browser's own insertion, which keeps it in the textarea's undo; the value set where the browser refuses it. */
  apply(ta, out) {
    if (!ta || !out) return
    const old = ta.value, next = out.text
    let p = 0, q = 0
    while (p < old.length && p < next.length && old[p] === next[p]) p++
    while (q < old.length - p && q < next.length - p && old[old.length - 1 - q] === next[next.length - 1 - q]) q++
    const put = next.slice(p, next.length - q)
    ta.focus()
    if (old !== next) {
      ta.setSelectionRange(p, old.length - q)
      let done = false
      try { done = document.execCommand(put === '' ? 'delete' : 'insertText', false, put) } catch (e) {}
      if (!done || ta.value !== next) {
        ta.value = next
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }
    ta.setSelectionRange(out.start, out.end)
  }

  run(edit) {
    const ta = this.state.open ? this.full : this.ta
    if (ta) this.apply(ta, edit(ta.value, ta.selectionStart, ta.selectionEnd))
  }

  key = (ev) => {
    const ta = ev.currentTarget, leave = this.leave
    this.leave = ev.key === 'Escape'
    if (ev.isComposing || ev.keyCode === 229) return
    const bare = !ev.ctrlKey && !ev.metaKey && !ev.altKey
    const keyed = (ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && KEYED[ev.key.toLowerCase()]
    const edit = keyed || (bare && !ev.shiftKey && ev.key === 'Enter' ? continueList : bare && ev.key === 'Tab' && !leave ? (t, a, b) => indentLines(t, a, b, ev.shiftKey) : null)
    if (keyed) ev.preventDefault()
    const out = edit ? edit(ta.value, ta.selectionStart, ta.selectionEnd) : null
    if (out) { ev.preventDefault(); this.apply(ta, out) }
  }

  show(view) {
    promptView = view
    this.setState({ view })
  }

  closeFull = () => { if (this.dialog && this.dialog.open) this.dialog.close() }

  closed = () => {
    this.setState({ open: false })
    if (this.opener) this.opener.focus()
  }

  tools(off) {
    return html`<div class="pe-tools" role="group" aria-label="Formatting">${TOOLS.map(([name, what, key, edit]) => html`<button type="button" class="ico bare" aria-label=${what} title=${what + (key ? ' (' + MOD + key + ')' : '')} disabled=${off}
      onMouseDown=${(ev) => ev.preventDefault()} onClick=${() => this.run(edit)}>${icon(name, 17)}</button>`)}</div>`
  }

  /** A box of what atelier writes, before or after the part: in the panel and the writing column, bounded, with its own scroll and Show all; whole in the expanded preview. */
  box(place, text, where, formatted, caption) {
    const key = where + '-' + place, boxKey = key + (formatted ? '-md' : '')
    const whole = where === 'whole', all = !!this.state.all[key]
    this.marks[boxKey] = this.state.view + '|' + all + '|' + text
    return html`<div class=${'pe-ro pe-' + place + (whole || all ? '' : ' bounded')} role="region" aria-label=${caption} tabindex=${whole ? undefined : '0'}
        ref=${whole ? undefined : (el) => { this.boxes[boxKey] = el }}>
      <div class="pe-cap"><span>${caption}</span>${!whole && (all || this.state.over[boxKey])
        ? html`<button type="button" class="pe-more" aria-expanded=${String(all)} onClick=${() => this.setState((s) => ({ all: { ...s.all, [key]: !all } }))}>${all ? 'Show less' : 'Show all'}</button>` : null}</div>
      ${formatted ? html`<div class="md">${mdNodes(parseMarkdown(text))}</div>` : html`<div class="pe-text mono">${place === 'before' ? text.replace(/\n+$/, '') : text.replace(/^\n+/, '')}</div>`}
    </div>`
  }

  /** What stands where atelier's text before the part goes, when there is none: what atelier will write (pending), or a line (note). */
  stand() {
    const { pending, note } = this.props
    if (pending) return html`<div class="pe-ro pe-before bounded pe-held"><div class="pe-cap"><span>${BEFORE}</span></div><div class="pe-text">${pending}</div></div>`
    return note ? html`<div class="pe-note">${note}</div>` : null
  }

  writer(where) {
    const { id, value, placeholder, around, onValue } = this.props
    const text = str(value), full = where === 'full', tid = full ? id + '-full' : id
    return html`<div class="pe-doc">
      ${around ? this.box('before', around.before, where, false, BEFORE) : this.stand()}
      <div class="pe-edit">
        <pre class="pe-hl mono" aria-hidden="true">${highlightNodes(text)}</pre>
        <textarea id=${tid} class="pe-ta mono" ref=${(el) => { if (full) this.full = el; else this.ta = el }} value=${text} placeholder=${placeholder || ''} spellcheck="true"
          aria-describedby=${tid + '-keys'} onInput=${(ev) => onValue(ev.target.value)} onKeyDown=${this.key} onScroll=${(ev) => { if (ev.target.scrollTop) ev.target.scrollTop = 0 }}></textarea>
      </div>
      ${around && around.after ? this.box('after', around.after, where, false, AFTER) : null}
      <span id=${tid + '-keys'} class="vh">${KEYS_HELP}</span>
    </div>`
  }

  previewer(where) {
    const { value, around } = this.props
    const text = str(value), empty = text.trim() === ''
    return html`<div class="pe-doc pe-pv">
      ${!around ? this.stand() : empty ? this.box('before', around.without, where, true, ALONE) : this.box('before', around.before, where, true, BEFORE)}
      <div class="pe-mine" ref=${where === 'whole' ? (el) => { this.mine = el } : undefined}>
        <div class="pe-cap"><span>Yours</span></div>
        ${empty
          ? html`<p class="pe-none">${around ? 'Nothing of yours: the agent gets what atelier writes, alone.' : 'Nothing of yours yet.'}</p>`
          : html`<div class="md">${mdNodes(parseMarkdown(text))}</div>`}
      </div>
      ${around && !empty && around.after ? this.box('after', around.after, where, true, AFTER) : null}
    </div>`
  }

  expanded() {
    const { id, label, mark, title } = this.props
    return html`<div class="pe-dhead">
        <h2 id=${id + '-full-title'} class="pe-dtitle"><label for=${id + '-full'}>${label}</label>${title ? html`<span>${title}</span>` : null}</h2>
        ${mark()}
        <span style="flex: 1 1 auto"></span>
        ${this.tools(false)}
        <button type="button" class="ico bare" aria-label="Close the whole-window editor" title="Close (Esc)" onClick=${this.closeFull}>${icon('close')}</button>
      </div>
      <div class="pe-split">
        <div class="pe-col">${this.writer('full')}</div>
        <div class="pe-col pe-side" role="region" aria-label="The whole prompt, formatted" tabindex="0" ref=${(el) => { this.side = el }}>${this.previewer('whole')}</div>
      </div>`
  }

  render({ id, label, mark }, s) {
    const preview = s.view === 'preview'
    return html`<div class="pe">
      <div class="pe-bar">
        <span class="lblrow"><label for=${id} title=${label}>${label}</label>${mark()}</span>
        ${this.tools(preview)}
        <div class="pe-views" role="group" aria-label="View">
          <button type="button" aria-pressed=${String(!preview)} onClick=${() => this.show('write')}>Write</button>
          <button type="button" aria-pressed=${String(preview)} onClick=${() => this.show('preview')}>Preview</button>
        </div>
        <button type="button" class="ico bare" ref=${(el) => { this.opener = el }} aria-haspopup="dialog" aria-label="Write it in the whole window"
          title="Write it in the whole window, the whole prompt beside it" onClick=${() => this.setState({ open: true })}>${icon('expand', 17)}</button>
      </div>
      <div hidden=${preview}>${this.writer('panel')}</div>
      ${preview ? this.previewer('panel') : null}
      <dialog class="pe-dialog" ref=${(el) => { this.dialog = el }} aria-labelledby=${id + '-full-title'} onClose=${this.closed}>${s.open ? this.expanded() : null}</dialog>
    </div>`
  }
}

/** How a stage works, as the panel's eyebrow says it. */
const MODE_NAMES = { lead: 'the design lead’s', orchestrated: 'with an orchestrator', parallel: 'no orchestrator', command: 'a command' }
/** What a team does at a stage, by how the stage works. */
const TEAM_IN = {
  lead: 'the lead calls it in on the draft spec, and settles its objections.',
  orchestrated: 'the stage’s orchestrator hands it work, a task or a note, and reads its reports.',
  parallel: 'it gets the stage’s input at once with every other team that is on, and its report is its part of the stage’s.',
}

const SAVED_NOTE = (path) => 'Saved ' + path + '. A run reads it as it starts; /atelier reload reads it now.'
const GONE = 'The editor’s server has stopped: run /atelier edit again.'

class App extends Component {
  constructor(props) {
    super(props)
    let dockH = DOCK_H
    try { const h = Number(localStorage.getItem(DOCK_KEY)); if (Number.isFinite(h) && h > 0) dockH = h } catch (e) {}
    let theme = ''
    try { theme = localStorage.getItem(THEME_KEY) || '' } catch (e) {}
    if (theme !== 'light' && theme !== 'dark') {
      try { theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light' } catch (e) { theme = 'light' }
    }
    this.drag = null
    this.timers = {}
    this.latest = {}
    this.reqSeq = 0
    this.state = {
      phase: 'loading', failure: '', server: null, configs: [], cur: 'project',
      theme, dockH, sel: 'lead', tab: 'set', dock: true, zoom: 1, pan: { x: 0, y: 0 }, fit: true,
      note: null, confirm: null, naming: null, gone: false, saving: false, copied: false,
    }
  }

  // ---- the server

  async api(method, path, body) {
    let res
    try {
      res = await fetch(path, {
        method,
        headers: body === undefined ? { 'X-Atelier-Token': TOKEN } : { 'X-Atelier-Token': TOKEN, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (e) {
      this.serverGone()
      throw new Error('the editor’s server does not answer')
    }
    let data = null
    try { data = await res.json() } catch (e) {}
    if (!res.ok) throw new Error((data && data.error) || 'the server answered ' + res.status)
    return data
  }

  serverGone() {
    clearInterval(this.pinger)
    if (!this.state.gone) this.setState({ gone: true })
  }

  async load() {
    try {
      const state = await this.api('GET', '/api/state')
      const configs = (state.configs || []).map((entry) => ({ ...entry, dirty: false, rev: 0, savedHere: false, draft: false }))
      const inForce = configs.some((entry) => entry.id === state.inForce) ? state.inForce : 'project'
      this.setState({ phase: 'ready', server: this.metaOf(state), configs, cur: configs.some((entry) => entry.id === inForce) ? inForce : (configs[0] || {}).id })
      setTimeout(() => this.fit(), 60)
    } catch (e) {
      this.setState({ phase: 'failed', failure: e.message })
    }
  }

  metaOf(state) {
    return { version: state.version, cwd: state.cwd, globalsDir: state.globalsDir, chosen: state.chosen, inForce: state.inForce, defaults: state.defaults }
  }

  /** After a save: what is in force may have changed, and the files' comments. */
  async refreshMeta() {
    try {
      const state = await this.api('GET', '/api/state')
      const fresh = new Map((state.configs || []).map((entry) => [entry.id, entry]))
      this.setState((s) => ({
        server: this.metaOf(state),
        configs: s.configs.map((entry) => {
          const there = fresh.get(entry.id)
          return there ? { ...entry, exists: there.exists, hasComments: there.hasComments, path: there.path, broken: entry.dirty ? entry.broken : there.broken } : entry
        }),
      }))
    } catch (e) {}
  }

  schedulePreview(id) {
    clearTimeout(this.timers[id])
    this.timers[id] = setTimeout(() => this.preview(id), 150)
  }

  async preview(id) {
    const entry = this.state.configs.find((x) => x.id === id)
    if (!entry || this.state.gone) return
    const seq = ++this.reqSeq
    this.latest[id] = seq
    try {
      const res = await this.api('POST', '/api/preview', { id, raw: entry.raw })
      if (this.latest[id] !== seq) return
      this.patch(id, (x) => ({ ...x, effective: res.effective, problems: res.problems || [], prompts: res.prompts || null, text: res.text || '' }))
    } catch (e) {
      if (this.latest[id] === seq && !this.state.gone) this.setState({ note: { kind: 'fail', text: 'The preview failed: ' + e.message } })
    }
  }

  async save(force) {
    const entry = this.cur()
    if (!entry || this.state.saving) return
    if (!force && !entry.savedHere && entry.broken) {
      this.setState({ confirm: { id: entry.id, text: entry.path + ' is not valid YAML, so the editor started from an empty configuration. Saving replaces the file with what the editor holds.' } })
      return
    }
    if (!force && !entry.savedHere && entry.hasComments) {
      this.setState({ confirm: { id: entry.id, text: entry.path + ' holds comments. Saving rewrites the file from what the editor holds, and drops its comments.' } })
      return
    }
    const id = entry.id, rev = entry.rev, seq = ++this.reqSeq
    this.latest[id] = seq
    clearTimeout(this.timers[id])
    this.setState({ confirm: null, saving: true })
    try {
      const res = await this.api('PUT', '/api/config', { id, raw: entry.raw })
      const fresh = this.latest[id] === seq ? { effective: res.effective, problems: res.problems || [], prompts: res.prompts || null, text: res.text || '' } : {}
      this.patch(id, (x) => ({ ...x, ...fresh, exists: true, broken: false, draft: false, savedHere: true, path: res.path || x.path, dirty: x.rev !== rev }), {
        saving: false, note: { kind: 'info', text: SAVED_NOTE(res.path || entry.path) },
      })
      this.refreshMeta()
    } catch (e) {
      this.setState({ saving: false, note: { kind: 'fail', text: 'Not saved: ' + e.message } })
    }
  }

  // ---- the configs

  cur() {
    const s = this.state
    return s.configs.find((x) => x.id === s.cur) || s.configs[0]
  }

  patch(id, fn, extra) {
    this.setState((s) => ({ configs: s.configs.map((x) => (x.id === id ? fn(x) : x)), ...(extra || {}) }))
  }

  /** Every edit ends here: raw changes, the config is unsaved, and the server is asked what it makes of it. */
  updateRaw(fn, extra) {
    const id = this.cur().id
    this.patch(id, (x) => ({ ...x, raw: fn(x.raw), dirty: true, rev: x.rev + 1 }), extra)
    this.schedulePreview(id)
  }

  write(path, value) { this.updateRaw((raw) => setIn(raw, path, value)) }
  unset(path, keep) { this.updateRaw((raw) => unsetIn(raw, path, keep || 0)) }

  pick(id) {
    this.setState({ cur: id, sel: 'lead', tab: 'set', note: null, confirm: null })
    this.refit()
  }

  importFrom(id) {
    const s = this.state, src = s.configs.find((x) => x.id === id), dst = this.cur()
    if (!src || !dst || src.id === dst.id) return
    const from = src.raw
    this.updateRaw((raw) => mergeRaw(raw, from), {
      confirm: null,
      note: { kind: 'info', text: 'Imported ' + src.name + ' into ' + dst.path + ': what it sets is laid over this configuration, key by key. It is a copy: a later change to ' + src.name + ' does not follow. Not saved yet.' },
    })
    this.refit()
  }

  newConfig(name) {
    const s = this.state, dir = s.server.globalsDir
    const id = 'global:' + name
    const entry = { id, scope: 'global', name, path: dir + '/' + name + '.yml', exists: false, broken: false, hasComments: false, raw: {}, effective: null, problems: [], prompts: null, text: '', dirty: true, rev: 1, savedHere: false, draft: true }
    const projects = s.configs.filter((x) => x.scope === 'project')
    const globals = s.configs.filter((x) => x.scope === 'global').concat([entry]).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    this.setState({
      configs: projects.concat(globals), cur: id, naming: null, sel: 'lead', tab: 'set', confirm: null,
      note: { kind: 'info', text: 'New configuration ' + name + ': nothing is set in it yet, so it is what atelier reads off a project. The first save writes ' + entry.path + '. Choose it for a repository with /atelier use ' + name + '.' },
    })
    this.schedulePreview(id)
    this.refit()
  }

  // ---- the teams

  teamOp(fn, extra) { this.updateRaw(fn, extra) }

  /** A new team at a stage; one that extends a built-in team gets the stage written when it is not its parent's (restage). */
  addTeam(base, stage, taken, restage) {
    const name = base ? freeName(base + '-', 2, taken) : freeName('new-team-', 1, taken)
    const make = (raw) => (!base ? addOwnTeam(raw, name, stage) : restage ? setIn(addExtendingTeam(raw, name, base), ['teams', name, 'stage'], stage) : addExtendingTeam(raw, name, base))
    this.teamOp(make, { sel: 't:' + name, tab: 'set', dock: true })
    this.refit()
  }

  renameTeam(from, to) {
    this.teamOp((raw) => renameTeam(raw, from, to), { sel: 't:' + to })
  }

  // ---- the stages

  renameStage(from, to, ctx) {
    this.updateRaw((raw) => renameStage(raw, ctx, from, to), { sel: 's:' + to })
  }

  /**
   * The settings of a stage: its name (one of the person's own), what it is
   * for, how it works, its command when it is one, where it sends back, what
   * it keeps for the person, its place (all but design), and removing it.
   */
  stagePanel(st, h) {
    const { raw, ctx, shown, teams, defaults, test, textField, numField, stepper, markOf, F } = h
    const name = st.name
    const op = (fn, extra) => this.updateRaw(fn, extra)
    // a field of the stage's entry: set when raw's entry has one of these keys; unsetting takes them out
    const field = (keys, value, write) => ({
      set: keys.some((key) => stageFieldSet(raw, name, key)), value, write,
      unset: () => op((r) => keys.reduce((out, key) => unsetStageField(out, ctx, name, key), r)),
    })
    const usual = usualStage(name, ctx)
    const mine = (h.problems || []).filter((p) => p === 'stages.' + name || ['.', ' ', ':'].some((c) => p.startsWith('stages.' + name + c)))
    // what atelier says of the stage, else what the page sees of it before atelier is asked (where it sends back is said under Sends back)
    const said = mine.length ? mine : [st.problem].filter(Boolean)
    const isLead = st.mode === 'lead', isCommand = st.mode === 'command', isTests = name === 'tests' && st.isBuiltin
    // The form is the same for every stage: a bar (what the stage is, Remove), then the same cells in
    // the same places. A cell that does not apply to a stage is shown, disabled, with why, so that nothing moves
    // from one stage to the next; its hint always takes the same room. What only one way of working has is in a tab
    // of its own: the Orchestrator tab, the Command tab.
    const hint = (text, warn) => html`<span class=${warn ? 'warn' : 'hint'}>${text}</span>`

    // ---- the first row: what it is
    const names = shown.map((x) => x.name).filter((x) => x !== name)
    const nameCell = st.isBuiltin
      ? html`<div class="lbl"><span class="lblrow"><label for="s-name">Name</label></span><input id="s-name" class="mono" value=${name} disabled />${hint('A built-in stage keeps its name.')}</div>`
      : html`<div class="lbl"><span class="lblrow"><label for="s-name">Name</label></span><${NameInput} id="s-name" name=${name} problemOf=${(v) => stageNameProblem(v, names)} onRename=${(v) => this.renameStage(name, v, ctx)} /></div>`
    const descCell = html`<div class="span2">${textField('s-desc', 'What it is for', field(['description'], st.description, (v) => op((r) => setStageField(r, ctx, name, 'description', v))), { placeholder: 'One line', hint: 'One line, shown under the stage’s name.' })}</div>`

    // how it works: the lead's stage and the built-in tests keep theirs; a command has no team, so none may be on at it
    const onTeams = teams.filter((x) => x.stage === name && x.max > 0 && !x.incomplete).map((x) => x.name)
    const howF = field(['orchestrator', 'run'], st.mode, (v) => { op((r) => setStageMode(r, ctx, name, v)); this.refit() })
    const noCommand = !isCommand && onTeams.length > 0
    const HOW_OPTS = [['parallel', 'No orchestrator'], ['orchestrated', 'With an orchestrator'], ['command', noCommand ? 'A command (its teams off first)' : 'A command']]
    const fixedHow = isLead ? ['With the design lead', 'You and the lead settle the spec before the run.']
      : isTests ? ['A command', 'Always a command: what it runs is in the Command tab.'] : null
    const howHint = { parallel: 'Every team that is on gets the same input, at once.', orchestrated: 'An agent of the stage splits the work among its teams: the Orchestrator tab.', command: 'No agent, no team: what it runs is in the Command tab.' }[st.mode] || ''
    const howCell = html`<div class="lbl"><span class="lblrow"><label for="s-how">How it works</label>${fixedHow ? null : markOf(howF, 'how it works')}</span>
      ${fixedHow
        ? html`<select id="s-how" disabled><option>${fixedHow[0]}</option></select>`
        : html`<select id="s-how" value=${st.mode} title=${noCommand ? 'A command has no team: turn ' + listed(onTeams) + ' off to make it one.' : ''} onChange=${(ev) => howF.write(ev.target.value)}>${HOW_OPTS.map((o) => html`<option value=${o[0]} disabled=${o[0] === 'command' && noCommand}>${o[1]}</option>`)}</select>`}
      ${hint(fixedHow ? fixedHow[1] : howHint)}</div>`

    // ---- the second row: what goes back, and what is kept for the person
    // where it sends back: a stage placed before it, the lead's aside
    const targets = sendsBackTargets(shown, name)
    const sb = st.sendsBack
    const was = usual.sendsBack || { rounds: 1, then: 'continue' }
    const sendTo = (v) => { op((r) => setSendsBack(r, ctx, name, v === '' ? null : { to: v, rounds: sb ? sb.rounds : was.rounds, then: sb ? sb.then : was.then })); this.refit() }
    const sbF = field(['sends_back'], sb ? sb.to : '', sendTo)
    const TO_OPTS = [['', 'Off']].concat(targets.map((x) => [x, 'To ' + x]), sb && !targets.includes(sb.to) ? [[sb.to, 'To ' + sb.to + ' (not before it)']] : [])
    const sbHint = isLead ? 'The lead’s stage sends nothing back.'
      : sb ? 'On a failure the run goes back to ' + sb.to + ', then through each stage after it.'
      : !targets.length ? 'No stage before it to send back to.'
      : isCommand ? 'When its command fails, the run stops.' : 'What its teams find goes in its report.'
    const THEN_OPTS = [['continue', 'continue'], ['stop', 'stop'], ['ask', 'ask you']]
    const THEN_HINT = { continue: 'The run goes on; what is left goes in the final report.', stop: 'The run stops.', ask: 'The lead asks you: retry, continue or stop.' }
    const sbPart = (k) => ({ set: false, value: sb ? sb[k] : '–', write: (v) => op((r) => setSendsBack(r, ctx, name, { ...sb, [k]: v })), unset: () => {} })
    const backCell = html`<div class="lbl"><span class="lblrow"><label for="s-back">Sends back</label>${isLead ? null : markOf(sbF, 'where it sends back')}</span>
      <select id="s-back" value=${sb ? sb.to : ''} disabled=${isLead || (!sb && !targets.length)} onChange=${(ev) => sbF.write(ev.target.value)}>${TO_OPTS.map((o) => html`<option value=${o[0]}>${o[1]}</option>`)}</select>
      ${st.sendsBackProblem ? hint(st.sendsBackProblem, true) : hint(sbHint)}</div>`
    const roundsCell = stepper('Rounds', sbPart('rounds'), 1, MOST_ROUNDS, null, sb ? 'How many times in a run it may send back.' : 'For a stage that sends back.', !sb)
    const thenCell = html`<div class="lbl"><span class="lblrow"><label for="s-then">Once the rounds are used</label></span>
      <select id="s-then" value=${sb ? sb.then : ''} disabled=${!sb} onChange=${(ev) => sbPart('then').write(ev.target.value)}>${sb ? THEN_OPTS.map((o) => html`<option value=${o[0]}>${o[1]}</option>`) : html`<option value="">–</option>`}</select>
      ${hint(sb ? THEN_HINT[sb.then] : 'For a stage that sends back.')}</div>`

    // what it keeps for the person: a stage with teams finds it; a command or the lead's stage has none, unless the file says so
    const decF = field(['decisions'], st.decisions || '', (v) => { op((r) => setDecisions(r, ctx, name, v || null)); this.refit() })
    const noDec = (isLead || isCommand) && !st.decisions
    const DEC_HINT = { '': 'Nothing is kept apart for you.', end: 'What takes your decision reaches you in the run’s last message.', now: 'The run waits on your answer, which goes on with its report.' }
    const decCell = html`<div class="lbl"><span class="lblrow"><label for="s-dec">Decisions</label>${noDec ? null : markOf(decF, 'the decisions')}</span>
      <select id="s-dec" value=${st.decisions || ''} disabled=${noDec} onChange=${(ev) => decF.write(ev.target.value)}>${[['', 'None'], ['end', 'At the end'], ['now', 'Now']].map((o) => html`<option value=${o[0]}>${o[1]}</option>`)}</select>
      ${hint(noDec ? (isLead ? 'The lead’s stage is already yours.' : 'A command finds nothing to decide.') : DEC_HINT[st.decisions || ''])}</div>`

    // ---- the bar: any stage but the last one left can go (a stage moves by its title, in the graph)
    const problem = stageRemoveProblem(raw, name, shown)
    const builtinTeams = (defaults.teams || []).filter((x) => x.isBuiltin && x.stage === name).map((x) => x.name)
    const yours = teamsIn(raw, name)
    const removeHint = problem || [
      builtinTeams.length ? (builtinTeams.length === 1 ? 'Its built-in team, ' + builtinTeams[0] + ', goes' : 'Its built-in teams, ' + builtinTeams.join(', ') + ', go') + ' out of force with it.' : '',
      yours.length ? 'Atelier refuses your teams in it (' + yours.join(', ') + ') until they have another stage.' : '',
    ].filter(Boolean).join(' ') || 'Take this stage out of the pipeline.'
    const remove = () => { op((r) => removeStage(r, ctx, name), { sel: 'lead', tab: 'set' }); this.refit() }
    const intro = {
      lead: 'The lead writes the spec with you and calls its teams in on it; the run starts once you approve it.',
      orchestrated: 'It gets the spec and the reports of the stages before it. Its orchestrator splits the work among its teams and writes its report.',
      parallel: 'It gets the spec and the reports of the stages before it. Every team that is on gets that at once, and their reports are its report.',
      command: 'It runs a command: no agent, no team. It passes when the command exits with 0.',
    }[st.mode] + (sb || st.decisions || isLead ? '' : ' It declares nothing else, so it only hands over to the next.')
    return html`<div class="col">
      <div class="sbar">
        <div class="hint" title=${intro}>${intro}</div>
        <span title=${removeHint}><button type="button" class="btn" disabled=${!!problem} onClick=${remove} style="border-color: var(--fail); color: var(--fail)">Remove stage</button></span>
      </div>
      ${said.length ? html`<ul class="warn" style="margin: 0; padding-left: 18px">${said.map((p) => html`<li>${p}</li>`)}</ul>` : null}
      <div class="sform">
        ${nameCell}${descCell}${howCell}
        ${backCell}${roundsCell}${thenCell}${decCell}
      </div>
    </div>`
  }

  /** What a command stage runs: its command, and what every command stage shares. */
  stageCommandPanel(st, h) {
    const { raw, ctx, test, textField, numField, F } = h
    const name = st.name, isTests = name === 'tests' && st.isBuiltin
    const runF = {
      set: stageFieldSet(raw, name, 'run'), value: st.run,
      write: (v) => this.updateRaw((r) => setStageField(r, ctx, name, 'run', v)),
      unset: () => this.updateRaw((r) => unsetStageField(r, ctx, name, 'run')),
    }
    return html`<div class="grid">
      <div class="hint full">What ${name} runs, through sh -c from the project’s root. It passes when the command exits with 0.</div>
      <div class="wide">${textField('s-run', 'Command', runF, { mono: true, placeholder: isTests ? test.command || 'the project’s test command' : 'npm run e2e',
        hint: isTests ? 'Left empty: the project’s test command, beside, and the teams’ own.' : 'One command; chain several with &&.' })}</div>
      ${isTests ? textField('s-test', 'The project’s test command', F(['test', 'command'], test.command), { mono: true, placeholder: 'npm test', hint: 'test.command: what tests runs with no command of its own.' }) : null}
      ${numField('s-timeout', 'Time limit, seconds', F(['test', 'timeout_seconds'], test.timeoutSeconds), 1, 600, 'test.timeout_seconds: every command stage’s.')}
    </div>`
  }

  /** The settings of a stage's orchestrator: each over what every stage's orchestrator has. */
  stageOrchPanel(st, h) {
    const { raw, ctx, prompts, textField, selectField, promptField, listField, EFFORT_OPTS, MODEL_HINT } = h
    const name = st.name, o = st.orchestrator || {}
    const op = (fn) => this.updateRaw(fn)
    const OF = (key) => ({
      set: stageOrchSet(raw, name, key), value: o[key],
      write: (v) => op((r) => setStageOrch(r, ctx, name, key, v)),
      unset: () => op((r) => setStageOrch(r, ctx, name, key, undefined)),
    })
    const around = prompts ? (prompts.stages || {})[name] : null
    return html`<div class="pform">
      ${promptField('so-prompt', 'Added to its instructions', OF('prompt'), 'How you want this stage driven', around,
        { pending: prompts && !around ? 'atelier writes the rest of these instructions around yours once it takes the stage as it stands.' : '', title: 'the orchestrator of ' + name })}
      <div class="col">
        <div class="hint">The agent of ${name} that splits its work among its teams, then writes the stage’s report. What is not set here is what every stage’s orchestrator has: the design lead’s Orchestrators, by default.</div>
        ${textField('so-model', 'Model', OF('model'), { list: 'models', placeholder: 'session’s subagent default', hint: MODEL_HINT })}
        ${selectField('so-effort', 'Effort', OF('effort'), EFFORT_OPTS)}
        ${listField('so-skills', 'Skills loaded before it starts', OF('skills'), 'my-plugin:tdd, code-review', 'Separated by commas, named as /skills lists them.')}
      </div>
    </div>`
  }

  // ---- the view

  componentDidMount() {
    this.load()
    this.pinger = setInterval(() => { this.api('POST', '/api/ping', {}).catch(() => {}) }, 30000)
    this.onUnload = (ev) => {
      if (this.state.configs.some((x) => x.dirty)) { ev.preventDefault(); ev.returnValue = '' }
    }
    this.onResize = () => this.refit()
    // an open menu closes on a press or a turn of the wheel anywhere but on it and on what opens it
    this.onPress = (ev) => {
      if (this.state.menu && !(ev.target && ev.target.closest && ev.target.closest('.menu, [data-menu]'))) this.setState({ menu: null })
    }
    this.onKey = (ev) => { if (ev.key === 'Escape' && this.state.menu) this.setState({ menu: null }) }
    window.addEventListener('keydown', this.onKey)
    window.addEventListener('pointerdown', this.onPress, true)
    window.addEventListener('wheel', this.onPress, true)
    window.addEventListener('beforeunload', this.onUnload)
    window.addEventListener('resize', this.onResize)
  }

  componentWillUnmount() {
    clearInterval(this.pinger)
    window.removeEventListener('beforeunload', this.onUnload)
    window.removeEventListener('resize', this.onResize)
    window.removeEventListener('keydown', this.onKey)
    window.removeEventListener('pointerdown', this.onPress, true)
    window.removeEventListener('wheel', this.onPress, true)
    if (this.observer) this.observer.disconnect()
  }

  componentDidUpdate() {
    // a menu that has just opened takes the focus, so that the keyboard reaches its choices
    const open = this.state.menu ? this.state.menu.id : null
    if (open !== this.menuFor) {
      this.menuFor = open
      const first = open && document.querySelector('.menu > button')
      if (first) first.focus()
    }
    if (this.state.fit && this.size && this.fitFor && this.fitFor !== this.fitKey()) this.refit()
  }

  /** The graph's region: the wheel zooms it (and must not scroll anything), and its size changes refit it. */
  setRegion(el) {
    if (el === this.regionEl) return
    if (this.regionEl) this.regionEl.removeEventListener('wheel', this.onWheel)
    if (this.observer) this.observer.disconnect()
    this.regionEl = el
    if (!el) return
    this.onWheel = (ev) => {
      ev.preventDefault()
      const r = el.getBoundingClientRect()
      this.zoomAt(this.state.zoom * Math.exp(-ev.deltaY * 0.0015), ev.clientX - r.left, ev.clientY - r.top)
    }
    el.addEventListener('wheel', this.onWheel, { passive: false })
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this.refit())
      this.observer.observe(el)
    }
  }

  fitKey() {
    const el = this.regionEl
    return this.size.w + 'x' + this.size.h + ':' + this.state.dock + ':' + (el ? el.clientWidth + 'x' + el.clientHeight : '')
  }

  fit() {
    const el = this.regionEl
    if (!el || !this.size || !el.clientWidth || !el.clientHeight) return
    const rw = el.clientWidth, rh = el.clientHeight
    const z = Math.max(0.3, Math.min(1, (rw - 24) / this.size.w, (rh - 24) / this.size.h))
    const pan = { x: Math.round(Math.max(12, (rw - this.size.w * z) / 2)), y: Math.round(Math.max(12, (rh - this.size.h * z) / 2)) }
    this.fitFor = this.fitKey()
    const s = this.state
    if (s.fit && s.zoom === z && s.pan.x === pan.x && s.pan.y === pan.y) return
    this.setState({ zoom: z, pan, fit: true })
  }

  refit() {
    if (this.state.fit) setTimeout(() => { if (this.state.fit) this.fit() }, 40)
  }

  zoomAt(z2, px, py) {
    const s = this.state, z = Math.max(0.3, Math.min(2, z2))
    this.setState({ zoom: z, pan: { x: px - ((px - s.pan.x) * z) / s.zoom, y: py - ((py - s.pan.y) * z) / s.zoom }, fit: false })
  }

  zoomStep(f) {
    const el = this.regionEl
    this.zoomAt(this.state.zoom * f, el ? el.clientWidth / 2 : 0, el ? el.clientHeight / 2 : 0)
  }

  setDockH(h, keep) {
    const dockH = dockFit(h)
    if (keep) { try { localStorage.setItem(DOCK_KEY, String(dockH)) } catch (e) {} }
    if (dockH !== this.state.dockH) this.setState({ dockH })
    if (keep) this.refit()
  }

  setTheme(theme) {
    try { localStorage.setItem(THEME_KEY, theme) } catch (e) {}
    this.setState({ theme })
  }

  async copyText(text) {
    try {
      await navigator.clipboard.writeText(text)
      this.setState({ copied: true })
      setTimeout(() => this.setState({ copied: false }), 1500)
    } catch (e) {
      const pre = document.getElementById('whole-file')
      if (pre) { const range = document.createRange(); range.selectNodeContents(pre); const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range) }
    }
  }

  // ---- render

  render() {
    const s = this.state, dark = s.theme === 'dark'
    const appClass = dark ? 'app dark' : 'app'
    if (s.phase !== 'ready') {
      return html`<div class=${appClass}><div style="padding: 24px">${s.phase === 'loading' && !s.gone
        ? html`<span class="hint">Reading the configurations…</span>`
        : html`<div class="strip fail" role="alert">${s.gone ? GONE : 'The editor could not read the configurations: ' + s.failure}</div>`}</div></div>`
    }
    const entry = this.cur()
    const meta = s.server, defaults = meta.defaults || {}
    const raw = isMap(entry.raw) ? entry.raw : {}
    const eff = entry.effective || defaults
    const scope = entry.scope
    // the graph draws raw's list as atelier reads it, so that a stage being set up stays in place while atelier refuses it
    const ctx = stageCtx(eff, defaults)
    const shown = workingStages(raw, ctx)
    const teams = graphTeams(raw, eff, defaults, shown)
    const stageOf = (name) => shown.find((x) => x.name === name)
    const L = layoutGraph(shown, teams)
    this.size = { w: L.boardW, h: L.boardH }
    const { box } = L
    const lead = shown.find((x) => x.mode === 'lead')
    const after = shown.filter((x) => x.mode !== 'lead')
    const test = eff.test || {}, orch = eff.orchestrator || {}
    const SYS = {
      spec: { title: 'You', sub: 'your request', chip: 'start', what: 'What you ask for. The design lead turns it into a spec with you, then a run takes it through the stages, one after the other.' },
      lead: { title: 'design lead', sub: eff.leadArtifact ? 'session · artifact' : 'your session', chip: 'pinned', what: !after.length
        ? 'Your own session. It writes the spec with you, calls the design teams in on it and settles their objections. No stage comes after design: the approved spec is where this workflow ends.'
        : lead ? 'Your own session. It writes the spec with you, calls the design teams in on it, settles their objections, then starts the run.' : 'Your own session. It writes the spec with you, then starts the run. There is no design stage: no team reads the spec before the run.' },
      done: { title: 'You', sub: !after.length ? 'the spec' : 'the final report', chip: 'end', what: !after.length
        ? 'The approved spec, settled with the design lead: this workflow ends at design.'
        : 'One message from the lead as the run ends: each stage’s report in short, what was sent back and how many times, what is still to fix, and what was kept for your decision.' },
    }
    const teamOf = (id) => teams.find((t) => t.id === id)
    let sel = s.sel
    // a selection the arrangement leaves out (a stage removed, a team gone) falls back to the lead
    const known = SYS[sel] || teamOf(sel) || (sel.startsWith('s:') && stageOf(sel.slice(2)))
    if (!known) sel = 'lead'
    // the stage the selection belongs to: its frame is outlined, its arrows lit
    const selStage = sel.startsWith('s:') ? sel.slice(2) : sel === 'lead' && lead ? lead.name : (teamOf(sel) || {}).stage || ''
    const nameOf = (id) => (SYS[id] ? SYS[id].title : id.startsWith('s:') ? id.slice(2) : id)
    const E = flowEdges(L)
    const { edges, labels } = routeEdges(E, L, selStage ? 's:' + selStage : sel)
    const taken = [...new Set(teams.map((t) => t.name).concat((defaults.teams || []).map((t) => t.name)))]
    const count = (t) => (t.max === 0 ? 'off' : (t.min === t.max ? t.max : t.min + '–' + t.max) + (t.max === 1 ? ' agent' : ' agents'))
    // what "Add a team" and "Add a stage" offer: shown as a menu where the person clicked
    const teamChoices = (st) => {
      const EXT = {
        critics: 'One more critics team, your instructions added. It reads: it owns no path.',
        implementers: 'A second code team, your instructions added: give it paths of its own and it writes them.',
        testers: 'A second tests team, your instructions added, say end-to-end tests: give it paths.',
        reviewers: 'One more review team, your instructions added, say performance. It reads.',
      }
      // the built-in teams of this stage first: a team that extends one may sit at any stage but a command
      const builtins = (defaults.teams || []).filter((x) => x.isBuiltin && EXT[x.name]).sort((a, b) => (a.stage === st ? 0 : 1) - (b.stage === st ? 0 : 1))
      return [{ label: 'Your own team', text: 'Written from scratch: give it paths and it writes them, none and it reads, say a security check.', color: 'var(--ink)', add: () => this.addTeam('', st, taken) }].concat(
        builtins.map((b) => ({ label: 'Extends ' + b.name, text: EXT[b.name], color: colorOf(b, DEFAULT_STAGES), add: () => this.addTeam(b.name, st, taken, b.stage !== st) })))
    }
    const stageChoices = () => {
      const names = shown.map((x) => x.name)
      const fresh = freeStageName(names)
      const addOp = (fn, id) => { this.updateRaw(fn, { sel: id, tab: 'set', dock: true }); this.refit() }
      // a stage added goes last: the person drags its title to its place
      const options = [{ label: 'A stage of your own', color: 'var(--review)', text: 'Added last as ' + fresh + ', with a name and nothing else: it only hands over. Drag its title to its place.', add: () => addOp((r) => addStage(r, ctx, fresh), 's:' + fresh) }]
      const BACK = {
        design: 'First: you and the lead settle the spec before the run.',
        build: 'An orchestrator hands its teams the tasks. Added last: drag it to its place.',
        tests: 'The project’s test command; when it fails, back to build. Added last.',
        review: 'Its teams read the result; what is to fix goes back to build. Added last.',
      }
      for (const name of BUILTIN_STAGES) {
        if (!names.includes(name)) options.push({ label: name.charAt(0).toUpperCase() + name.slice(1) + ' back', color: stageColor(usualStage(name, ctx)), text: BACK[name], add: () => addOp((r) => addBuiltinStage(r, ctx, name), 's:' + name) })
      }
      return options
    }
    // opens the menu under what was clicked, kept inside the graph's area; one choice alone is taken at once
    const openMenu = (id, options, ev) => {
      if (this.drag && this.drag.moved) return
      if (s.menu && s.menu.id === id) { this.setState({ menu: null }); return }
      if (options.length === 1) { this.setState({ menu: null }); options[0].add(); return }
      const r = ev.currentTarget.getBoundingClientRect()
      const area = ev.currentTarget.closest('[role="region"]')
      const g = area ? area.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
      const w = 300, h = 12 + options.length * 66
      this.setState({ menu: { id, x: Math.max(8, Math.min(r.left - g.left, g.width - w - 8)), y: Math.max(8, Math.min(r.bottom - g.top + 6, g.height - h - 8)) } })
    }
    const menuOptions = !s.menu ? null : s.menu.id === 'add-stage' ? stageChoices() : s.menu.id.startsWith('g-') && box[s.menu.id] ? teamChoices(s.menu.id.slice(2)) : null
    const menu = menuOptions ? html`<div class="menu" role="menu" aria-label=${s.menu.id === 'add-stage' ? 'Add a stage' : 'Add a team'} style=${'left: ' + s.menu.x + 'px; top: ' + s.menu.y + 'px'}>
      ${menuOptions.map((o) => html`<button type="button" role="menuitem" onClick=${() => { this.setState({ menu: null }); o.add() }}>
        <span style=${'display: flex; align-items: center; gap: 6px; font-weight: 600; color: ' + o.color}>${icon('plus', 14)}${o.label}</span><span>${o.text}</span></button>`)}
    </div>` : null
    const keepTab = s.tab === 'file' ? '' : s.tab
    const choose = (id, tab) => { if (this.drag && this.drag.moved) return; this.setState({ sel: id, dock: true, tab: tab === undefined ? keepTab : tab }); this.refit() }

    // a card: You, the lead, a stage's orchestrator or command, a team, or "Add a team"; ox, oy the corner of what holds it
    const card = (n, ox, oy) => {
      const bx = box[n.id]
      const place = 'left: ' + (bx.x - ox) + 'px; top: ' + (bx.y - oy) + 'px; width: ' + bx.w + 'px; height: ' + bx.h + 'px'
      if (n.ghost) {
        const col = stageColor(stageOf(n.ghost)), open = !!s.menu && s.menu.id === n.id
        return html`<button type="button" class="ghost" data-menu aria-haspopup="menu" aria-expanded=${String(open)} onClick=${(ev) => openMenu(n.id, teamChoices(n.ghost), ev)} aria-label=${'Add a team to ' + n.ghost}
          style=${place + '; color: ' + col + (open ? '; border-color: ' + col + '; background: var(--panel)' : '')}>${icon('plus', 15)}Add a team</button>`
      }
      let title, sub, color = 'var(--ink)', chip = '', glass = false, on = false, mono = false, off = false, pick
      if (SYS[n.id]) {
        title = SYS[n.id].title; sub = SYS[n.id].sub; glass = true; on = sel === n.id; pick = () => choose(n.id)
      } else if (n.orch) {
        const o = stageOf(n.orch).orchestrator || {}
        title = 'orchestrator'; sub = (o.model || 'session model') + ' · ' + (o.effort || ''); glass = true; on = sel === 's:' + n.orch && s.tab === 'orch'; pick = () => choose('s:' + n.orch, 'orch')
      } else if (n.command) {
        const st = stageOf(n.command), usesProject = st.isBuiltin && st.name === 'tests' && !st.run
        title = st.run || (usesProject ? test.command || 'the project’s test command' : 'no command yet'); mono = !!(st.run || (usesProject && test.command))
        sub = 'exit code: pass or fail'; on = sel === 's:' + n.command && s.tab === 'cmd'; pick = () => choose('s:' + n.command, 'cmd')
      } else {
        title = n.name; color = colorOf(n, shown); chip = n.isBuiltin ? '' : n.incomplete ? 'incomplete' : n.base ? 'extends' : 'yours'
        sub = count(n) + (n.max === 0 ? '' : ' · ' + (n.model || 'session model')); on = sel === n.id; off = n.max === 0; pick = () => choose(n.id)
      }
      const border = n.incomplete ? '1.5px dashed var(--fail)' : glass ? '1.5px solid var(--ink)' : '1px solid ' + (on ? color : 'var(--edge)')
      const ring = on ? '0 0 0 3px ' + (glass || color === 'var(--ink)' ? 'var(--edge)' : color) : 'none'
      return html`<button type="button" class="card" onClick=${pick} aria-pressed=${String(on)} title=${title}
        style=${place + '; opacity: ' + (off ? 0.55 : 1) + '; border: ' + border + '; background: ' + (glass ? 'var(--glass)' : 'var(--panel)') + '; box-shadow: ' + ring}>
        <span class="card-title"><span class=${mono ? 'mono' : ''} style=${'color: ' + color + (mono ? '; font-size: 13.5px' : '')}>${title}</span>${chip ? html`<span class="chip" style=${'flex: none' + (n.incomplete ? '; border-color: var(--fail); color: var(--fail)' : '')}>${chip}</span>` : null}</span>
        <span class="card-sub">${sub}</span>
      </button>`
    }

    // the frames: one per stage, its title a button that selects the stage and, but for design, drags it to another place;
    // a click in the frame's empty space selects the stage too (its cards and buttons keep their own click)
    const slots = L.frames.filter((f) => f.stage.name !== 'design').map((f) => ({ name: f.stage.name, left: f.x, right: f.x + f.w + GEOM.G }))
    this.stageCtx = { slots, ctx }
    const bd = s.bandDrag && slots.some((x) => x.name === s.bandDrag.name) ? s.bandDrag : null
    const from = bd ? slots.findIndex((x) => x.name === bd.name) : -1, to = bd ? dropSlot(slots, bd.name, bd.dx) : -1
    const dropMark = bd && to !== from ? html`<div aria-hidden="true" style=${'position: absolute; left: ' + ((to < from ? slots[to].left - GEOM.G / 2 : slots[to].left + GEOM.WF + GEOM.G / 2) - 1) + 'px; top: ' + (L.top - 12) + 'px; width: 3px; height: ' + (L.FH + 24) + 'px; border-radius: 2px; background: var(--review); opacity: .75; pointer-events: none'}></div>` : null
    const frames = L.frames.map((f) => {
      const st = f.stage, id = 's:' + st.name, on = selStage === st.name, color = stageColor(st)
      const line = stageLine(st, f.passed), wrong = st.problem || st.sendsBackProblem
      const movable = st.name !== 'design' && slots.length > 1, held = !!bd && bd.name === st.name
      const grab = movable ? (ev) => { this.drag = { band: st.name, sx: ev.clientX, sy: ev.clientY, moved: false } } : undefined
      // from the keyboard, Shift and an arrow move the stage one place (Alt and an arrow is the browser's back and forward);
      // a frame that changes place loses the focus, so its title takes it again
      const nudge = movable ? (ev) => {
        if (!ev.shiftKey || (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight')) return
        ev.preventDefault(); this.updateRaw((r) => moveStage(r, ctx, st.name, ev.key === 'ArrowLeft' ? -1 : 1)); this.refit()
        requestAnimationFrame(() => { const band = Array.from(document.querySelectorAll('.band')).find((b) => b.dataset.stage === st.name); if (band) band.focus() })
      } : undefined
      const edge = wrong ? '; border-color: var(--fail)' : on || held ? '; border-color: ' + color + '; box-shadow: 0 0 0 1px ' + color : ''
      return html`<div key=${st.name} class=${'frame' + (f.passed ? ' passed' : '') + (held ? ' held' : '')} style=${'left: ' + f.x + 'px; top: ' + f.y + 'px; width: ' + f.w + 'px; height: ' + f.h + 'px' + edge + (held ? '; transform: translateX(' + bd.dx + 'px)' : '')}
        onClick=${(ev) => { if (ev.target === ev.currentTarget) choose(id, 'set') }}>
        <button type="button" class=${'band' + (movable ? ' movable' : '')} data-stage=${st.name} aria-pressed=${String(sel === id)} onClick=${() => choose(id, 'set')} onPointerDown=${grab} onKeyDown=${nudge}
          title=${st.name + (st.description ? ': ' + st.description : '') + (wrong ? '. ' + wrong : '') + '. Click to set the stage up' + (movable ? ', drag to move it among the stages after design (or Shift and an arrow key).' : '.')}>
          <span class="eyebrow" style=${'color: ' + color}>${st.name}</span><span>${line}</span>
          ${movable ? html`<svg class="dots" width="10" height="16" viewBox="0 0 10 16" aria-hidden="true"><circle cx="2" cy="2" r="1.4" /><circle cx="8" cy="2" r="1.4" /><circle cx="2" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="2" cy="14" r="1.4" /><circle cx="8" cy="14" r="1.4" /></svg>` : null}
        </button>
        ${f.items.map((n) => card(n, f.x, f.y))}
      </div>`
    })
    const loose = ['spec'].concat(L.leadAlone ? ['lead'] : [], ['done']).map((id) => card({ id }, 0, 0))
    const ab = box['add-stage']
    const addStageButton = html`<button type="button" class="addstage" data-menu aria-haspopup="menu" aria-expanded=${String(!!s.menu && s.menu.id === 'add-stage')} title="Add a stage to the run" onClick=${(ev) => openMenu('add-stage', stageChoices(), ev)}
      style=${'position: absolute; left: ' + ab.x + 'px; top: ' + ab.y + 'px; height: ' + ab.h + 'px'}>${icon('plus', 15)}Add a stage</button>`

    // the fields: each shows raw when its key is set there, else the effective value
    const markOf = (f, label) => (f.set
      ? html`<button type="button" class="unset" aria-label=${'Unset ' + label} title=${'Set in this file. Click to unset it: back to ' + (scope === 'project' ? 'the default' : 'what the project gives')} onClick=${f.unset}>${icon('reset', 13)}</button>`
      : null)
    const F = (path, effValue, keep) => {
      const set = hasIn(raw, path)
      return { set, value: set ? getIn(raw, path) : effValue, write: (v) => this.write(path, v), unset: () => this.unset(path, keep || 0) }
    }
    const head = (id, label, f) => html`<span class="lblrow"><label for=${id} title=${label}>${label}</label>${f ? markOf(f, label) : null}</span>`
    const hintOf = (text) => (text ? html`<span class="hint">${text}</span>` : null)
    const textField = (id, label, f, o = {}) => html`<div class="lbl">${head(id, label, f)}<input id=${id} class=${o.mono ? 'mono' : ''} list=${o.list} value=${str(f.value)} placeholder=${o.placeholder || ''} onInput=${(ev) => f.write(ev.target.value)} />${hintOf(o.hint)}</div>`
    // the person's part of a prompt, in the editor that shows what atelier writes around it (around: null, the part alone)
    const prompts = entry.prompts || null
    const promptField = (id, label, f, placeholder, around, o = {}) => html`<${PromptEditor} id=${id} label=${label} mark=${() => markOf(f, label)} value=${str(f.value)} onValue=${f.write}
      placeholder=${placeholder} around=${around || null} note=${o.note || ''} pending=${o.pending || ''} title=${o.title || ''} />`
    const selectField = (id, label, f, options) => {
      const v = str(f.value)
      const opts = options.some((o) => o[0] === v) ? options : options.concat([[v, v + ' (not one atelier knows)']])
      return html`<div class="lbl">${head(id, label, f)}<select id=${id} value=${v} onChange=${(ev) => f.write(ev.target.value)}>${opts.map((o) => html`<option value=${o[0]}>${o[1]}</option>`)}</select></div>`
    }
    const numField = (id, label, f, lo, hi, hint) => html`<div class="lbl">${head(id, label, f)}<${DraftInput} id=${id} mono numeric value=${f.value} format=${numText} parse=${toNumber} check=${wholeIn(lo, hi)} onValue=${f.write} />${hintOf(hint)}</div>`
    const listField = (id, label, f, placeholder, hint) => html`<div class="lbl">${head(id, label, f)}<${DraftInput} id=${id} mono value=${f.value} format=${listText} parse=${splitList} placeholder=${placeholder} onValue=${f.write} />${hintOf(hint)}</div>`
    // off: the value shown, its buttons disabled (the hint says why)
    const stepper = (label, f, lo, hi, onSet, hint, off) => {
      const n = Number.isInteger(f.value) ? f.value : Number(f.value) || 0
      const to = (m) => { const v = clamp(m, lo, hi); if (v !== n || !f.set) (onSet || f.write)(v) }
      return html`<div class="lbl" role="group" aria-label=${label}><span class="lblrow"><span>${label}</span>${markOf(f, label)}</span>
        <div class=${off ? 'step off' : 'step'}><button type="button" aria-label="One fewer" disabled=${off || n <= lo} onClick=${() => to(n - 1)}>${icon('minus', 15)}</button><span class="mono">${str(f.value)}</span><button type="button" aria-label="One more" disabled=${off || n >= hi} onClick=${() => to(n + 1)}>${icon('plus', 15)}</button></div>${hintOf(hint)}</div>`
    }
    const EFFORT_OPTS = EFFORTS.map((e) => [e, e])
    const MODE_OPTS = [['', 'as the session'], ['default', 'default: ask'], ['acceptEdits', 'acceptEdits: edits are not asked about'], ['plan', 'plan'], ['auto', 'auto'], ['dontAsk', 'dontAsk'], ['bypassPermissions', 'bypassPermissions']]
    const MODEL_HINT = 'An alias or a full id; empty: the session’s subagent default.'

    // the selected card or stage
    const i = { color: 'var(--ink)', eyebrow: 'Click a stage or a card to set it up', title: 'Nothing selected', what: '' }
    const t = teamOf(sel)
    let kind = 'none'
    const stSel = sel.startsWith('s:') ? stageOf(sel.slice(2)) : null
    if (stSel) {
      kind = 'stage'
      Object.assign(i, { eyebrow: MODE_NAMES[stSel.mode] + ' · ' + (stSel.isBuiltin ? 'built-in' : 'yours'), title: stSel.name, color: stageColor(stSel), what: stSel.description || 'No description yet.' })
    } else if (SYS[sel]) {
      kind = sel === 'lead' ? 'lead' : 'sys'
      Object.assign(i, { eyebrow: SYS[sel].chip, title: SYS[sel].title, what: SYS[sel].what })
    } else if (t) {
      kind = 'team'
      Object.assign(i, { eyebrow: kindOf(t) + ' · ' + t.stage + (t.incomplete ? ' · incomplete' : ''), title: t.name, color: colorOf(t, shown), what: t.description || 'No description yet.' })
    }
    const TABS = ({
      none: [], sys: [['flow', 'In and out']],
      stage: [['set', 'Settings']].concat(stSel && stSel.mode === 'orchestrated' ? [['orch', 'Orchestrator']] : stSel && stSel.mode === 'command' ? [['cmd', 'Command']] : [], [['flow', 'In and out']]),
      lead: [['set', 'Settings'], ['brief', 'Brief'], ['orchs', 'Orchestrators, by default'], ['flow', 'In and out']],
      team: [['set', 'Settings'], ['paths', 'Files'], ['angles', 'Angles'], ['brief', 'Prompt and skills'], ['flow', 'In and out']],
    })[kind].concat([['file', 'The whole file']])
    const tab = TABS.some((x) => x[0] === s.tab) ? s.tab : TABS[0][0]
    const h = { raw, ctx, shown, teams, defaults, eff, test, problems: entry.problems || [], prompts, F, markOf, head, textField, promptField, selectField, numField, listField, stepper, EFFORT_OPTS, MODE_OPTS, MODEL_HINT }

    let panel = null
    if (tab === 'file') {
      panel = html`<div class="col">
        <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap"><div class="hint" style="flex: 1 1 300px">What saving writes to <span class="mono">${entry.path}</span>${scope === 'global' ? ': only what is set here, laid over what atelier reads off a project.' : ', the whole configuration of this project.'}</div>
        <button type="button" class="btn" onClick=${() => this.copyText(entry.text || '')}>${s.copied ? 'Copied' : 'Copy'}</button></div>
        <pre id="whole-file" class="mono" tabindex="0" aria-label="The configuration file" style="margin: 0; padding: 14px; border-radius: 10px; border: 1px solid var(--line); background: var(--bg); font-size: 13px; line-height: 1.5; overflow: auto">${entry.text || ''}</pre>
      </div>`
    } else if (tab === 'flow') {
      // a team's arrows are its stage's; the lead's, its stage's when it has one
      const at = kind === 'team' ? 's:' + t.stage : sel === 'lead' && lead ? 's:' + lead.name : sel
      const tst = kind === 'team' ? stageOf(t.stage) : null
      const line = (x) => html`<div style="font-size: 13.5px"><span style="font-weight: 600">${x.name}</span><span style="color: var(--mute)"> · ${x.what}</span></div>`
      const verb = (e, out) => (e.kind === 'back' ? 'sends back ' : e.kind === 'decide' ? (out ? 'keeps for you ' : 'keeps ') : '') + e.what
      const ins = E.filter((e) => e.to === at).map((e) => ({ name: nameOf(e.from), what: verb(e, false) }))
      const outs = E.filter((e) => e.from === at).map((e) => ({ name: nameOf(e.to), what: verb(e, true) }))
      const intro = tst ? 'A team of ' + tst.name + ': ' + TEAM_IN[tst.mode] : i.what
      panel = html`<div class="grid">
        <div style="font-size: 14.5px">${intro}</div>
        <div class="col" style="gap: 6px"><div class="eyebrow">${tst ? tst.name + ' receives' : 'Receives'}</div>${ins.length ? ins.map(line) : html`<div class="hint">Nothing.</div>`}</div>
        <div class="col" style="gap: 6px"><div class="eyebrow">${tst ? tst.name + ' hands to' : 'Hands to'}</div>${outs.length ? outs.map(line) : html`<div class="hint">Nothing.</div>`}</div>
      </div>`
    } else if (kind === 'stage' && tab === 'orch') {
      panel = this.stageOrchPanel(stSel, h)
    } else if (kind === 'stage' && tab === 'cmd') {
      panel = this.stageCommandPanel(stSel, h)
    } else if (kind === 'stage') {
      panel = this.stagePanel(stSel, h)
    } else if (kind === 'lead' && tab === 'set') {
      const art = F(['lead', 'artifact'], !!eff.leadArtifact)
      const on = art.value === true
      panel = html`<div class="grid">
        <div class="lbl wide">
          <span class="lblrow"><span>Artifact</span>${markOf(art, 'the artifact switch')}</span>
          <button type="button" role="switch" class="switch" aria-checked=${String(on)} onClick=${() => art.write(!on)}>
            <span aria-hidden="true" class="knob"></span><span>Open an artifact for each design</span>
          </button>
          <span class="hint">The lead opens a shared page with the spec, its diagrams and the open questions, for the two of you to comment on and work in.</span>
        </div>
        ${numField('agent-wait', 'Wait for an agent’s report, minutes', F(['agent_timeout_minutes'], eff.agentTimeoutMinutes), 1, 720, 'How long a stage waits for one agent’s report.')}
        ${numField('max-runs', 'Runs at once', F(['max_runs'], eff.maxRuns), 1, 8, 'How many runs may be under way at once in a session, each in a layer of its own. A run outside git goes alone.')}
        ${numField('board-refresh', 'Board refresh, seconds', F(['board', 'refresh_seconds'], eff.boardRefreshSeconds), 1, 600, 'How often the board of a run reads its state again.')}
        <div class="hint full">The lead is your own session: its model and effort are the session’s. What every stage’s orchestrator has is under Orchestrators, by default.</div>
        <div class="eyebrow full">Worktrees</div>
        ${WORKTREE_FIELDS.map((w) => {
          const f = F(['worktree', w.key], (eff.worktree || {})[w.field])
          if (w.kind === 'number') return numField('wt-' + w.key, w.label, f, w.lo, w.hi, w.hint)
          if (w.kind === 'text') return textField('wt-' + w.key, w.label, f, { mono: true, placeholder: w.placeholder, hint: w.hint })
          if (w.kind === 'list') return listField('wt-' + w.key, w.label, f, w.placeholder, w.hint)
          const isOn = f.value !== false
          return html`<div class="lbl wide">
            <span class="lblrow"><span>Worktrees</span>${markOf(f, 'the worktrees switch')}</span>
            <button type="button" role="switch" class="switch" aria-checked=${String(isOn)} onClick=${() => f.write(!isOn)}>
              <span aria-hidden="true" class="knob"></span><span>${w.label}</span>
            </button>
            <span class="hint">${w.hint}</span>
          </div>`
        })}
        <div class="hint full">Each command runs through sh -c with ATELIER_LAYER, ATELIER_BRANCH, ATELIER_BASE, ATELIER_WORKTREE, ATELIER_RUN and ATELIER_ROOT set.</div>
      </div>`
    } else if (kind === 'lead' && tab === 'brief') {
      panel = html`<div class="pform">
        ${promptField('lead-prompt', 'Added to the lead’s brief', F(['lead', 'prompt'], eff.leadPrompt), 'What every design of yours should respect', prompts && prompts.lead, { title: 'the design lead' })}
        <div class="col"><div class="hint">What the design lead reads when you turn atelier on, and again after each compaction. atelier writes it from this workflow; yours comes at its end.</div></div>
      </div>`
    } else if (kind === 'lead' && tab === 'orchs') {
      const using = shown.filter((x) => x.mode === 'orchestrated').map((x) => x.name)
      panel = html`<div class="pform">
        ${promptField('orch-prompt', 'Added to their instructions', F(['orchestrator', 'prompt'], orch.prompt), 'How you want a stage driven', null,
          { note: 'Added at the end of the instructions of every stage’s orchestrator, unless the stage sets its own in its Orchestrator tab.', title: 'every orchestrator' })}
        <div class="col">
          <div class="hint">What every stage’s orchestrator has, unless the stage sets its own in its Orchestrator tab. ${using.length ? 'In this workflow: ' + listed(using) + '.' : 'No stage of this workflow has an orchestrator.'}</div>
          ${textField('orch-model', 'Model', F(['orchestrator', 'model'], orch.model), { list: 'models', placeholder: 'session’s subagent default', hint: MODEL_HINT })}
          ${selectField('orch-effort', 'Effort', F(['orchestrator', 'effort'], orch.effort), EFFORT_OPTS)}
          ${selectField('orch-mode', 'File edits and other permissions', F(['orchestrator', 'permission_mode'], orch.permissionMode), MODE_OPTS)}
          ${listField('orch-skills', 'Skills loaded before it starts', F(['orchestrator', 'skills'], orch.skills || []), 'my-plugin:tdd, code-review', 'Separated by commas, named as /skills lists them.')}
        </div>
      </div>`
    } else if (kind === 'team') {
      panel = this.teamPanel(t, tab, { ...h, entry, taken })
    }

    const tabs = TABS.map((x) => {
      const on = s.dock && x[0] === tab
      return html`<button type="button" role="tab" id=${'tab-' + x[0]} aria-selected=${String(on)} aria-controls="node-panel" onClick=${() => { this.setState({ tab: x[0], dock: true }); this.refit() }}
        style=${'min-height: 40px; padding: 6px 12px; font-size: 13.5px; border: 0; border-bottom: 2px solid ' + (on ? 'var(--ink)' : 'transparent') + '; background: transparent; color: ' + (on ? 'var(--ink)' : 'var(--mute)') + '; font-weight: ' + (on ? 600 : 500)}>${x[1]}</button>`
    })
    const legend = (stroke, dash, text) => html`<span style="display: inline-flex; align-items: center; gap: 6px"><svg aria-hidden="true" width="24" height="8"><path d="M0 4h24" stroke=${stroke} stroke-width="1.5" stroke-dasharray=${dash}></path></svg>${text}</span>`

    return html`<div class=${appClass}>
      ${this.renderHeader(entry, dark)}
      <div style="flex: 1 1 0; min-height: 0; display: flex; align-items: stretch">
        ${this.renderNav(entry)}
        <main style="flex: 1 1 0; min-width: 0; min-height: 0; display: flex; flex-direction: column">
          ${this.renderStrips(entry)}
          <div style="flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; border-top: 1px solid var(--line)">
            <div style="position: relative; flex: 1 1 0; min-height: 160px">
              <div role="region" aria-label="Workflow graph" tabindex="0" class="board" ref=${this.regionRef} onPointerDown=${this.panStart} onPointerMove=${this.move} onPointerUp=${this.up} onPointerLeave=${this.up}
                style=${'position: absolute; inset: 0; overflow: hidden; touch-action: none; cursor: grab; background-size: ' + Math.round(20 * s.zoom * 100) / 100 + 'px ' + Math.round(20 * s.zoom * 100) / 100 + 'px; background-position: ' + s.pan.x + 'px ' + s.pan.y + 'px'}>
                <div style=${'position: absolute; left: 0; top: 0; width: ' + L.boardW + 'px; height: ' + L.boardH + 'px; transform: translate(' + s.pan.x + 'px, ' + s.pan.y + 'px) scale(' + s.zoom + '); transform-origin: 0 0'}>
                  <svg aria-hidden="true" width=${L.boardW} height=${L.boardH} style="position: absolute; left: 0; top: 0; pointer-events: none; overflow: visible">
                    ${edges.map((e) => html`<path d=${e.d} fill="none" stroke=${e.stroke} stroke-width=${e.width} stroke-dasharray=${e.dash}></path><path d=${e.head} fill=${e.stroke}></path>`)}
                  </svg>
                  ${frames}
                  ${loose}
                  ${dropMark}
                  ${addStageButton}
                  ${labels.map((l) => html`<span class="label" style=${'left: ' + l.x + 'px; top: ' + l.y + 'px; border-color: ' + l.border + '; color: ' + l.ink}>${l.mark ? html`<span class=${'mark ' + l.mark}>${icon(THEN_ICON[l.mark], 13)}</span>` : null}${l.text}</span>`)}
                </div>
              </div>
              ${menu}
              <div style="position: absolute; left: 12px; bottom: 12px; display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 12px; color: var(--mute); pointer-events: none" title="Click a stage or a card to set it up, turn the wheel to zoom, drag the background to move around">
                ${legend('currentColor', 'none', 'hands over')}
                ${legend('var(--fail)', '5 4', 'sends back: declared on the stage')}
                ${legend('var(--decide)', '5 4', 'kept for your decision')}
                ${[['ask', 'then asks you'], ['continue', 'then goes on'], ['stop', 'then stops']].map(([k, text]) => html`<span style="display: inline-flex; align-items: center; gap: 5px"><span class=${'mark ' + k}>${icon(THEN_ICON[k], 13)}</span>${text}</span>`)}
              </div>
              <div role="group" aria-label="Zoom" style="position: absolute; right: 10px; bottom: 10px; display: flex; align-items: center; gap: 2px; padding: 3px; border-radius: 8px; background: var(--panel); border: 1px solid var(--edge)">
                <button type="button" class="ico bare" aria-label="Zoom out" title="Zoom out" onClick=${() => this.zoomStep(0.8)}>${icon('minus')}</button>
                <span class="mono" style="min-width: 44px; text-align: center; font-size: 13px">${Math.round(s.zoom * 100) + '%'}</span>
                <button type="button" class="ico bare" aria-label="Zoom in" title="Zoom in" onClick=${() => this.zoomStep(1.25)}>${icon('plus')}</button>
                <span aria-hidden="true" style="align-self: stretch; width: 1px; margin: 4px 2px; background: var(--line)"></span>
                <button type="button" class="ico bare" aria-label="Show the whole graph" title="Show the whole graph" aria-pressed=${String(s.fit)} onClick=${() => { this.setState({ fit: true }); setTimeout(() => this.fit(), 0) }}>${icon('fit')}</button>
              </div>
            </div>
            <section aria-label="Settings of the selected node" class="dock" style=${'position: relative; flex: 0 0 auto; min-height: 0; display: flex; flex-direction: column; background: var(--panel); border-top: 2px solid ' + i.color}>
              ${s.dock ? html`<div class="grip" role="separator" aria-orientation="horizontal" aria-label="Height of the panel" title="Drag to resize the panel; double-click for its usual height" tabindex="0" aria-valuenow=${dockFit(s.dockH)} aria-valuemin=${DOCK_MIN}
                onPointerDown=${(ev) => { ev.preventDefault(); ev.currentTarget.setPointerCapture(ev.pointerId); this.grip = { y: ev.clientY, h: dockFit(s.dockH) } }}
                onPointerMove=${(ev) => { if (this.grip) this.setDockH(this.grip.h + this.grip.y - ev.clientY, false) }}
                onPointerUp=${(ev) => { if (!this.grip) return; this.setDockH(this.grip.h + this.grip.y - ev.clientY, true); this.grip = null }}
                onPointerCancel=${() => { this.grip = null }}
                onDblClick=${() => this.setDockH(DOCK_H, true)}
                onKeyDown=${(ev) => { const d = ev.key === 'ArrowUp' ? 24 : ev.key === 'ArrowDown' ? -24 : 0; if (d) { ev.preventDefault(); this.setDockH(dockFit(s.dockH) + d, true) } }}></div>` : null}
              <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 0 16px; padding: 0 8px 0 16px">
                <div style="flex: 0 1 auto; min-width: 0; display: flex; align-items: baseline; gap: 10px">
                  <h2 style=${'margin: 0; font-size: 15px; font-weight: 600; color: ' + i.color + '; overflow-wrap: anywhere'}>${i.title}</h2>
                  <span style="font-size: 12px; color: var(--mute); white-space: nowrap">${i.eyebrow}</span>
                </div>
                <div role="tablist" aria-label="Settings of the selected node" style="flex: 1 1 320px; display: flex; flex-wrap: wrap; gap: 2px">${tabs}</div>
                <button type="button" class="btn" aria-expanded=${String(s.dock)} aria-controls="node-panel" onClick=${() => { this.setState({ dock: !s.dock }); this.refit() }} class="ico bare" aria-label=${s.dock ? 'Collapse the panel' : 'Expand the panel'} title=${s.dock ? 'Collapse the panel' : 'Expand the panel'}>${icon(s.dock ? 'down' : 'up')}</button>
              </div>
              ${s.dock ? html`<div role="tabpanel" id="node-panel" aria-labelledby=${'tab-' + tab} key=${entry.id + '|' + sel + '|' + tab} style=${'flex: 0 0 auto; height: ' + dockFit(s.dockH) + 'px; overflow: auto; padding: 14px 16px 16px; border-top: 1px solid var(--line)'}>${panel}</div>` : null}
            </section>
          </div>
        </main>
      </div>
      <datalist id="models">${MODELS.map((m) => html`<option value=${m}></option>`)}</datalist>
    </div>`
  }

  teamPanel(t, tab, h) {
    const { raw, entry, taken, shown, defaults, prompts, F, markOf, textField, promptField, selectField, listField, stepper, EFFORT_OPTS, MODE_OPTS, MODEL_HINT } = h
    const name = t.name, keep = keepDepth(raw, name), at = ['teams', name]
    const TF = (keys, effValue) => F(at.concat(keys), effValue, keep)
    const canEdit = !t.isBuiltin && t.inRaw
    const parent = t.base ? (defaults.teams || []).find((x) => x.isBuiltin && x.name === t.base) : null
    const fixed = name === 'implementers' || name === 'testers'
    const mine = (entry.problems || []).filter((p) => p === 'teams.' + name || ['.', ' ', ':'].some((c) => p.startsWith('teams.' + name + c)))
    const st = shown.find((x) => x.name === t.stage)
    const mode = st ? st.mode : 'parallel'

    if (tab === 'set') {
      // a team sits at any stage but a command; one that extends a built-in team has its parent's unless it says otherwise
      const homes = shown.filter((x) => x.mode !== 'command')
      const rawStage = getIn(raw, at.concat(['stage']))
      const stageValue = homes.some((x) => x.name === str(rawStage)) ? str(rawStage) : t.base && parent && !own(getIn(raw, at) || {}, 'stage') && homes.some((x) => x.name === parent.stage) ? parent.stage : ''
      const STAGE_OPTS = (stageValue ? [] : [['', 'choose a stage']]).concat(homes.map((x) => [x.name, x.name + ': ' + HOW[x.mode]]))
      const setStage = (v) => {
        if (!v) return
        this.teamOp((r) => (parent && v === parent.stage ? unsetIn(r, at.concat(['stage']), keep) : setTeamStage(r, name, v)))
        this.refit()
      }
      const stageF = TF(['stage'], t.stage)
      const lockNote = t.isBuiltin ? 'A built-in team: its name and its stage are fixed.'
        : !t.inRaw ? 'It comes from what atelier reads off the project (' + kindOf(t) + '): its name and its stage are fixed here.'
        : t.base ? 'It extends ' + t.base + ': its instructions and bounds, at any stage but a command.'
        : 'A team of your own: you say what it does and where it sits.'
      const writesNote = writes(t) ? 'It writes: it owns ' + t.paths.length + (t.paths.length === 1 ? ' path' : ' paths') + ' (the Files tab), which no other team writes.' : 'It reads, and writes nothing: it owns no path (the Files tab).'
      const minF = TF(['min'], t.min), maxF = TF(['max'], t.max)
      const curMax = Number.isInteger(maxF.value) ? maxF.value : t.max
      const setMin = (v) => this.updateRaw((r) => { let out = setIn(r, at.concat(['min']), v); if (v > curMax) out = setIn(out, at.concat(['max']), v); return out })
      const setMax = (v) => this.updateRaw((r) => {
        let out = setIn(r, at.concat(['max']), v)
        const m = getIn(r, at.concat(['min']))
        if (Number.isInteger(m) && m > v) out = setIn(out, at.concat(['min']), v)
        return out
      })
      const on = curMax > 0
      const agentsNote = { lead: 'The design lead calls in as many as the spec needs, within these.', orchestrated: 'The stage’s orchestrator runs as many at once as there is work ready, within these.', parallel: 'They all get the stage’s input at once: one agent per angle, within these.' }[mode] || ''
      return html`<div class="grid">
        <div class="full" style="display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px">
          <div class="hint" style="flex: 0 1 auto; min-width: 0">${lockNote} ${writesNote} ${agentsNote}</div>
          ${fixed ? null : html`<button type="button" class="btn" aria-pressed=${String(on)} onClick=${() => this.teamOp((r) => (on ? turnTeamOff(r, name) : turnTeamOn(r, name)))}>${on ? 'Turn this team off' : 'Turn this team on'}</button>`}
        </div>
        ${t.incomplete ? html`<div class="warn full">Not in force yet: atelier refuses this team as it stands. A team of your own needs a stage and its instructions (the Prompt and skills tab).</div>` : null}
        ${mine.length ? html`<ul class="warn full" style="margin: 0; padding-left: 18px">${mine.map((p) => html`<li>${p}</li>`)}</ul>` : null}
        ${canEdit ? html`<div class="lbl"><span class="lblrow"><label for="t-name">Name</label></span><${NameInput} id="t-name" name=${name} problemOf=${(v) => teamNameProblem(v, taken.filter((x) => x !== name))} onRename=${(v) => this.renameTeam(name, v)} /></div>` : null}
        ${canEdit ? html`<div class="lbl"><span class="lblrow"><label for="t-stage">Stage</label>${t.base ? markOf(stageF, 'the stage') : null}</span><select id="t-stage" value=${stageValue} onChange=${(ev) => setStage(ev.target.value)}>${STAGE_OPTS.map((o) => html`<option value=${o[0]}>${o[1]}</option>`)}</select></div>` : null}
        <div class="wide">${textField('t-desc', 'What it is for', TF(['description'], t.description), { placeholder: 'One line' })}</div>
        ${stepper('Fewest agents', minF, 0, 8, setMin)}
        ${stepper('Most agents', maxF, 0, 8, setMax)}
        ${textField('t-model', 'Model', TF(['model'], t.model), { list: 'models', placeholder: 'session’s subagent default', hint: MODEL_HINT })}
        ${selectField('t-effort', 'Effort', TF(['effort'], t.effort), EFFORT_OPTS)}
        ${selectField('t-mode', 'File edits and other permissions', TF(['permission_mode'], t.permissionMode), MODE_OPTS)}
      </div>`
    }

    if (tab === 'paths') {
      const pathsF = TF(['paths'], t.paths)
      const list = Array.isArray(pathsF.value) ? pathsF.value.map(str) : []
      const teamTest = t.test || {}
      return html`<div class="grid">
        <div class="hint full">${list.length ? 'It writes: the files under these paths are its own, and no other team writes them. Every team may read them.' : 'It reads, and writes nothing: it owns no path. Give it one and it writes there, its edits accepted unless its permissions say otherwise.'}</div>
        <div class="lbl wide">
          <span class="lblrow"><span>Paths it owns</span>${markOf(pathsF, 'the paths')}</span>
          ${list.length === 0 ? html`<div class="hint">None.</div>` : html`<div class="rows">${list.map((glob) => html`<div><span class="mono" style="flex: 1; min-width: 0; overflow-wrap: anywhere; color: var(--ink)">${glob}</span><button type="button" class="ico bare" aria-label=${'Remove ' + glob} title=${'Remove ' + glob} onClick=${() => pathsF.write(list.filter((x) => x !== glob))}>${icon('close', 15)}</button></div>`)}</div>`}
        </div>
        <div class="col">
          <${AddGlob} onAdd=${(glob) => { if (!list.includes(glob)) pathsF.write(list.concat([glob])) }} />
          ${textField('t-test', 'Its own test command', TF(['test', 'command'], teamTest.command), { mono: true, placeholder: 'cargo test', hint: 'Run by the tests stage beside the project’s test command.' })}
        </div>
      </div>`
    }

    if (tab === 'angles') {
      const angF = TF(['angles'], t.angles)
      const angles = (Array.isArray(angF.value) ? angF.value : []).map((a) => (typeof a === 'string' ? { name: a, focus: '' } : isMap(a) ? { name: str(a.name), focus: str(a.focus) } : { name: '', focus: '' }))
      const put = (next) => angF.write(next)
      const swap = (k) => { if (k === 0) return; const next = angles.slice(); next[k - 1] = angles[k]; next[k] = angles[k - 1]; put(next) }
      return html`<div class="lbl" style="max-width: 820px">
        <span class="lblrow"><span>Angles</span>${markOf(angF, 'the angles')}</span>
        ${angles.map((a, k) => html`<div style="display: flex; align-items: center; gap: 8px">
          <input class="mono" style="flex: 0 0 170px; width: 170px" aria-label=${'Name of angle ' + (k + 1)} value=${a.name} placeholder="name" onInput=${(ev) => put(angles.map((x, j) => (j === k ? { ...x, name: ev.target.value } : x)))} />
          <input style="flex: 1 1 auto; min-width: 0" aria-label=${'What angle ' + (k + 1) + ' reads for'} value=${a.focus} placeholder="What this agent reads for" onInput=${(ev) => put(angles.map((x, j) => (j === k ? { ...x, focus: ev.target.value } : x)))} />
          <button type="button" class="ico bare" disabled=${k === 0} aria-label=${'Move angle ' + (k + 1) + ' up'} title="Move up" onClick=${() => swap(k)}>${icon('up', 15)}</button>
          <button type="button" class="ico bare" aria-label=${'Remove angle ' + (k + 1)} title="Remove" onClick=${() => put(angles.filter((x, j) => j !== k))}>${icon('close', 15)}</button>
        </div>`)}
        <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px">
          <button type="button" class="btn" onClick=${() => put(angles.concat([{ name: '', focus: '' }]))} style="display: inline-flex; align-items: center; gap: 6px">${icon('plus', 15)}Add an angle</button>
          <span class="hint">Each agent of the team reads from one angle, taken in this order. None: each works with the team’s instructions alone.</span>
        </div>
      </div>`
    }

    // tab === 'brief'
    const promptLabel = !t.isBuiltin && !t.base ? 'Its instructions' : 'Added to its instructions'
    // claude_md is true or false in the file; the select reads and writes it as text
    const mdF = TF(['claude_md'], t.claudeMd !== false)
    const mdSelect = { ...mdF, value: typeof mdF.value === 'boolean' ? String(mdF.value) : mdF.value, write: (v) => mdF.write(v === 'true') }
    const around = prompts ? (prompts.teams || {})[name] : null
    const pending = prompts && !around ? 'atelier writes the rest of this prompt around yours once it takes the team' + (!t.isBuiltin && !t.base ? ': a team of your own needs a stage and its instructions.' : ' as it stands.') : ''
    return html`<div class="pform">
      ${promptField('t-prompt', promptLabel, TF(['prompt'], t.prompt), 'Plain instructions, as you would brief a colleague', around, { pending, title: name })}
      <div class="col">
        <div class="hint">Each of its agents starts from an empty conversation. It gets this prompt as its system prompt, the skills below, the CLAUDE.md files (yours and the project’s) unless you leave them out, then the stage’s brief.</div>
        ${listField('t-skills', 'Skills loaded before it starts', TF(['skills'], t.skills), 'my-plugin:tdd, code-review', 'Separated by commas, named as /skills lists them.')}
        ${selectField('t-claudemd', 'The CLAUDE.md files', mdSelect, [['true', 'Given to its agents'], ['false', 'Left out']])}
        ${listField('t-tools', 'The only tools its agents may call', TF(['tools'], t.tools), 'Read, Grep, Glob, Edit', 'Separated by commas. Empty: every tool but the withheld ones.')}
        ${listField('t-notools', 'Tools withheld from its agents', TF(['disallowed_tools'], t.disallowedTools), 'WebSearch, WebFetch')}
        ${canEdit ? html`<button type="button" class="btn" onClick=${() => this.teamOp((r) => deleteTeam(r, name), { sel: 'lead', tab: 'set' })} style="align-self: flex-start; border-color: var(--fail); color: var(--fail)">Delete team</button>` : null}
      </div>
    </div>`
  }

  renderHeader(entry, dark) {
    const s = this.state
    const state = entry.dirty ? 'Changes not saved' : entry.savedHere ? 'Saved' : !entry.exists ? 'Not written yet' : 'No changes'
    const others = s.configs.filter((x) => x.dirty && x.id !== entry.id).length
    return html`<header style="display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding: 8px 16px; background: var(--panel); border-bottom: 1px solid var(--line)">
      <div style="display: flex; align-items: baseline; gap: 10px; flex: 1 1 260px; min-width: 0">
        <span style="font-size: 20px; font-weight: 600">atelier</span>
        <h1 style="margin: 0; min-width: 0; font-size: 15px; font-weight: 400; color: var(--mute); overflow-wrap: anywhere">Workflow editor · <span class="mono" title=${entry.path}>${entry.scope === 'project' ? entry.name : entry.path}</span></h1>
      </div>
      <span role="status" style=${'font-size: 13px; color: ' + (entry.dirty ? 'var(--impl)' : 'var(--mute)') + '; font-weight: ' + (entry.dirty ? 600 : 400)}>${state}${others ? ' · ' + others + (others === 1 ? ' other configuration unsaved' : ' other configurations unsaved') : ''}</span>
      <button type="button" class="ico" aria-label=${dark ? 'Switch to the light theme' : 'Switch to the dark theme'} title=${dark ? 'Switch to the light theme' : 'Switch to the dark theme'} onClick=${() => this.setTheme(dark ? 'light' : 'dark')}>${icon(dark ? 'sun' : 'moon')}</button>
      <button type="button" onClick=${() => this.save(false)} disabled=${s.saving} style="display: inline-flex; align-items: center; gap: 8px; min-height: 36px; padding: 6px 16px 6px 12px; border: 0; border-radius: 6px; background: var(--ink); color: var(--panel); font-weight: 600">${icon('save')}${s.saving ? 'Saving…' : 'Save'}</button>
    </header>`
  }

  renderNav(entry) {
    const s = this.state, meta = s.server
    const globals = s.configs.filter((x) => x.scope === 'global')
    const row = (x) => {
      const on = x.id === entry.id
      const notes = []
      if (x.scope === 'project') {
        if (meta.inForce === 'project') notes.push('in force here')
        if (!x.exists) notes.push('not written yet')
      } else {
        if (x.name === meta.chosen) notes.push('chosen for this repository')
        if (meta.inForce === x.id) notes.push('in force here')
        if (x.draft) notes.push('new, not saved yet')
      }
      if (x.broken) notes.push('not valid YAML')
      const note = notes.join(' · ')
      const what = 'Import ' + x.name + ' into ' + entry.name + ': a copy of what it sets, laid over this configuration'
      return html`<div class=${'cfg' + (on ? ' on' : '')}>
        <button type="button" class="cfg-pick" onClick=${() => this.pick(x.id)} aria-pressed=${String(on)}>
          <span class="mono" style="font-weight: 600; overflow-wrap: anywhere">${x.name}</span>
          ${note ? html`<span style="font-size: 12.5px; color: var(--mute)">${note.charAt(0).toUpperCase() + note.slice(1)}</span>` : null}
          ${x.dirty ? html`<span style="font-size: 12.5px; color: var(--impl); font-weight: 600">Unsaved changes</span>` : null}
        </button>
        ${x.scope === 'global' && !on ? html`<button type="button" class="cfg-import" onClick=${() => this.importFrom(x.id)} aria-label=${what} title=${what}>${icon('import', 17)}</button>` : null}
      </div>`
    }
    const project = s.configs.filter((x) => x.scope === 'project')
    let naming = null
    if (meta.globalsDir) {
      if (s.naming) {
        const text = s.naming.text
        const problem = configNameProblem(text.trim(), globals.map((x) => x.name))
        const create = () => { if (!problem) this.newConfig(text.trim()) }
        naming = html`<div class="col" style="gap: 8px">
          <div class="lbl"><label for="new-config">Name of the new configuration</label><input id="new-config" class="mono" value=${text} placeholder="frugal" aria-invalid=${text && problem ? 'true' : 'false'}
            onInput=${(ev) => this.setState({ naming: { text: ev.target.value } })} onKeyDown=${(ev) => { if (ev.key === 'Enter') create(); if (ev.key === 'Escape') this.setState({ naming: null }) }} /></div>
          ${text && problem ? html`<span class="warn">${problem}</span>` : null}
          <div style="display: flex; gap: 8px"><button type="button" class="btn" disabled=${!!problem} onClick=${create}>Create</button><button type="button" class="btn" onClick=${() => this.setState({ naming: null })}>Cancel</button></div>
        </div>`
      } else {
        naming = html`<button type="button" class="btn" onClick=${() => this.setState({ naming: { text: '' } })} style="display: flex; align-items: center; justify-content: center; gap: 8px; border-style: dashed; color: var(--mute)">${icon('plus', 16)}New configuration</button>`
      }
    }
    return html`<nav aria-label="Configurations" style="flex: 0 0 248px; min-width: 0; overflow: auto; padding: 14px 12px 14px 16px; border-right: 1px solid var(--line); display: flex; flex-direction: column; gap: 18px">
      <div style="display: flex; flex-direction: column; gap: 8px">
        <div class="eyebrow">This repository</div>
        ${project.map(row)}
        ${project.some((x) => !x.exists) ? html`<div class="hint">What is shown is what atelier reads off this project. Saving writes .atelier/atelier.yml, which is then the whole of this project’s config.</div>` : null}
      </div>
      <div style="display: flex; flex-direction: column; gap: 8px">
        <div class="eyebrow" title=${meta.globalsDir ? meta.globalsDir + '/<name>.yml' : ''}>Yours, for any project</div>
        ${meta.globalsDir ? null : html`<div class="hint">There is no folder for configurations of your own here.</div>`}
        ${globals.map(row)}
        ${naming}
        ${globals.length ? html`<div class="hint">${meta.inForce === 'project' ? 'None of these applies here: this repository has a file of its own.' : html`The chosen one applies here; /atelier use <span class="mono">${'<name>'}</span> chooses another.`}</div>` : null}
      </div>
    </nav>`
  }

  renderStrips(entry) {
    const s = this.state, items = []
    if (s.gone) items.push(html`<div class="strip fail" role="alert">${GONE}</div>`)
    if (s.confirm && s.confirm.id === entry.id) {
      items.push(html`<div class="strip" role="alert" style="display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px">
        <span style="flex: 1 1 320px">${s.confirm.text}</span>
        <button type="button" class="btn" onClick=${() => this.save(true)} style="border-color: var(--fail); color: var(--fail)">Save anyway</button>
        <button type="button" class="btn" onClick=${() => this.setState({ confirm: null })}>Cancel</button>
      </div>`)
    } else if (s.note) {
      items.push(html`<div class=${s.note.kind === 'fail' ? 'strip fail' : 'strip'} role="status">${s.note.text}</div>`)
    }
    const problems = entry.problems || []
    if (problems.length) {
      items.push(html`<div class="strip fail" role="status" style="max-height: 136px; overflow: auto">
        <span style="color: var(--fail); font-weight: 600">${problems.length === 1 ? 'A problem' : problems.length + ' problems'} in this configuration</span><span class="hint"> · atelier reads around ${problems.length === 1 ? 'it' : 'them'}: a key it cannot take keeps ${entry.scope === 'project' ? 'its default' : 'what the project has'}.</span>
        <ul>${problems.map((p) => html`<li>${p}</li>`)}</ul>
      </div>`)
    }
    return items.length ? html`<div style="display: flex; flex-direction: column; gap: 8px; padding: 10px 16px 0">${items}</div>` : null
  }

  // ---- dragging: a stage's title moves the stage, the background pans

  regionRef = (el) => this.setRegion(el)

  panStart = (ev) => {
    if (this.drag) return
    this.drag = { sx: ev.clientX, sy: ev.clientY, ox: this.state.pan.x, oy: this.state.pan.y, moved: false }
  }

  move = (ev) => {
    const d = this.drag
    if (!d) return
    const dx = ev.clientX - d.sx, dy = ev.clientY - d.sy
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 5) return
    d.moved = true
    if (d.band) { this.setState({ bandDrag: { name: d.band, dx: dx / this.state.zoom } }); return }
    this.setState({ pan: { x: d.ox + dx, y: d.oy + dy }, fit: false })
  }

  up = () => {
    const d = this.drag, bd = this.state.bandDrag
    if (bd) {
      // dropped: the stage takes the place it was dragged to
      const c = this.stageCtx, to = c ? dropSlot(c.slots, bd.name, bd.dx) : -1
      if (c && to >= 0) this.updateRaw((r) => moveStageTo(r, c.ctx, bd.name, to), { bandDrag: null, sel: 's:' + bd.name, tab: 'set', dock: true })
      else this.setState({ bandDrag: null })
      this.refit()
    }
    if (d && d.moved) setTimeout(() => { this.drag = null }, 0)
    else this.drag = null
  }
}

if (typeof document !== 'undefined') {
  const root = document.getElementById('root')
  if (root) render(html`<${App} />`, root)
}
