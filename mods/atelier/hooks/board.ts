import type { Focus, Layer, Pass, Return, Run, StageDef, Task, Worker } from '../types'
import { DEFAULT_CONFIG } from './config'
import type { BoardChange, Changes } from './diff'

export type BoardData = {
  /** The session's runs, in the order they started: those under way, and the last ones that ended. */
  runs: readonly Run[]
  /** The agents of the design stage. */
  design: readonly Worker[]
  focus: Focus | null
  /** What each run changed in its folder since it started, by the run's id; a run left out: not known. */
  changes: Readonly<Record<string, Changes>>
  /** What agents were given and what they reported, by the run's id and the name a log entry's detail carries: <run>/<detail>. */
  messages: Readonly<Record<string, string>>
  isEnabled: boolean
  /** The time the board was written, on the clock the run's times are from. */
  now: number
  refreshSeconds: number
  /** The config's stages, shown while there is no run; the defaults when left out. */
  stages?: readonly StageDef[]
  /** The session's stack of layers, the bottom first; none when left out. */
  stack?: readonly Layer[]
}

/** The column a task's card sits in. */
export type Column = 'backlog' | 'working' | 'ready' | 'failing' | 'passing' | 'blocked'

export const COLUMNS: readonly { id: Column; title: string }[] = [
  { id: 'backlog', title: 'Backlog' },
  { id: 'working', title: 'In progress' },
  { id: 'ready', title: 'Ready to test' },
  { id: 'failing', title: 'Failing' },
  { id: 'passing', title: 'Passing' },
  { id: 'blocked', title: 'Blocked' },
]

export const columnOf = (task: Task): Column => {
  if (task.verdict === 'blocked') {
    return 'blocked'
  }

  const sides = Object.values(task.sides)

  // A fix under way moves a failing card back to In progress.
  if (sides.includes('working')) {
    return 'working'
  }

  if (task.verdict === 'green') {
    return 'passing'
  }

  if (task.verdict === 'red') {
    return 'failing'
  }

  return sides.every(side => side === 'pending') ? 'backlog' : 'ready'
}

/** The steps the band and the board both show: the stages of the run, or of the config while there is none, then done. */
export const stepsOf = (run: Run | null, stages: readonly StageDef[]): string[] => [...(run?.stages ?? stages).map(stage => stage.name), 'done']

/** What a layer is stacked on, in words: the layer below and its branch, or the session's branch or commit. */
export const belowOf = (layer: Layer): string =>
  layer.on !== ''
    ? 'layer ' + layer.on + ' (' + layer.base + ')'
    : /^[0-9a-f]{40,64}$/.test(layer.base)
      ? 'the commit ' + layer.base.slice(0, 7)
      : layer.base

/** A return under way, in words: "tests sent back to build, round 2 of 3". */
export const returnLine = (back: Return): string => back.from + ' sent back to ' + back.to + ', round ' + back.round + ' of ' + back.rounds

/** The return the run is in while it is under way, the latest when several are; undefined when none. */
export const returnOf = (run: Run | null): Return | undefined => (run?.phase === 'running' ? run.returning.at(-1) : undefined)

/**
 * The step under way among steps: the run's stage, and done once it is over;
 * a run that was stopped stays at the stage it was at. With no run, design
 * where the pipeline has it. -1: none.
 */
export const stepOf = (run: Run | null, steps: readonly string[]): number =>
  run === null ? steps.indexOf('design') : run.phase === 'done' ? steps.length - 1 : steps.indexOf(run.stage)

const esc = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export const ago = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000))

  if (seconds < 60) {
    return seconds + ' s'
  }

  const minutes = Math.floor(seconds / 60)

  return minutes < 60 ? minutes + ' min' : Math.floor(minutes / 60) + ' h ' + (minutes % 60) + ' min'
}

const CSS = [
  ':root{--bg:#f6f5f2;--panel:#fff;--ink:#1d1c1a;--dim:#6f6b63;--line:#e3e0d9;--accent:#b4542a;--green:#2f7d4f;--red:#b93a32;--amber:#a66a00;--blue:#2c62a8}',
  '@media (prefers-color-scheme:dark){:root{--bg:#171614;--panel:#211f1c;--ink:#ece9e2;--dim:#9a958b;--line:#35322d;--accent:#e08a5b;--green:#6cc08b;--red:#ef7d74;--amber:#e0b050;--blue:#7fb0ee}}',
  '*{box-sizing:border-box}',
  'body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}',
  'header{padding:20px 28px 14px;border-bottom:1px solid var(--line);background:var(--panel)}',
  'h1{margin:0;font-size:20px;font-weight:650}h1 small{color:var(--dim);font-weight:400;font-size:13px;margin-left:10px}',
  'h2{margin:26px 0 10px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--dim)}',
  '.sub{color:var(--dim);margin-top:4px}.sub b{color:var(--ink);font-weight:600}',
  '.steps{display:flex;gap:6px;margin-top:14px;align-items:center}',
  '.step{padding:4px 12px;border-radius:999px;border:1px solid var(--line);color:var(--dim);font-size:12px}',
  '.step.done{border-color:var(--green);color:var(--green)}.step.now{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}',
  '.step.halt{background:var(--red);border-color:var(--red);color:#fff}',
  '.bar{height:6px;border-radius:3px;background:var(--line);margin-top:14px;overflow:hidden;display:flex}.bar i{display:block;height:100%}',
  '.bar .g{background:var(--green)}.bar .r{background:var(--red)}.bar .w{background:var(--blue)}.bar .b{background:var(--amber)}',
  'main{padding:6px 28px 40px}',
  '.board{display:grid;grid-template-columns:repeat(6,minmax(170px,1fr));gap:12px;overflow-x:auto}',
  '.col{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px;min-height:120px}',
  '.col h3{margin:0 0 10px;font-size:12px;font-weight:600;display:flex;justify-content:space-between;color:var(--dim)}',
  '.card{border:1px solid var(--line);border-left:3px solid var(--dim);border-radius:8px;padding:9px 10px;margin-bottom:8px;background:var(--bg)}',
  '.card.passing{border-left-color:var(--green)}.card.failing{border-left-color:var(--red)}.card.working{border-left-color:var(--blue)}.card.blocked{border-left-color:var(--amber)}',
  '.card .id{font:600 11px ui-monospace,monospace;color:var(--dim)}.card .title{font-weight:600;margin:2px 0 7px}',
  '.chips{display:flex;gap:5px;flex-wrap:wrap}.chip{font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--line);color:var(--dim)}',
  '.chip.working{color:var(--blue);border-color:var(--blue)}.chip.reported{color:var(--green);border-color:var(--green)}.chip.failed{color:var(--red);border-color:var(--red)}',
  '.note{margin-top:7px;font-size:12px;color:var(--dim)}',
  'table{border-collapse:collapse;width:100%;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}',
  'th,td{text-align:left;padding:7px 12px;border-bottom:1px solid var(--line);font-size:13px;vertical-align:top}th{color:var(--dim);font-weight:500;font-size:12px}tr:last-child td{border-bottom:0}',
  '.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:var(--dim)}',
  '.dot.running{background:var(--blue);animation:pulse 1.2s infinite}.dot.done{background:var(--green)}.dot.failed,.dot.stopped{background:var(--red)}',
  '@keyframes pulse{50%{opacity:.35}}',
  '.q{background:var(--panel);border:1px solid var(--amber);border-radius:10px;padding:10px 12px;margin-bottom:8px}.q.answered{border-color:var(--line)}.q .a{color:var(--dim);margin-top:4px}',
  '.log{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:8px 12px;font:12px/1.6 ui-monospace,monospace;max-height:260px;overflow:auto}.log span{color:var(--dim);display:inline-block;min-width:11ch;margin-right:1ch}',
  '.log summary{cursor:pointer;list-style:none}.log summary::-webkit-details-marker{display:none}.log summary::after{content:" [+]";color:var(--accent);font-weight:600}.log details[open]>summary::after{content:" [−]"}',
  '.log pre{margin:4px 0 10px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,monospace}',
  '.log:has(details[open]){max-height:none}',
  '.sum{color:var(--dim);margin:-4px 0 10px;font-size:13px}.plus{color:var(--green)}.minus{color:var(--red)}',
  '.file{background:var(--panel);border:1px solid var(--line);border-radius:10px;margin-bottom:8px;overflow:hidden}',
  '.file summary{padding:8px 12px;cursor:pointer;display:flex;gap:8px;align-items:center;flex-wrap:wrap}.file summary code{font:12.5px ui-monospace,monospace}',
  '.file summary .counts{margin-left:auto;font:12px ui-monospace,monospace;white-space:nowrap}',
  '.st{font:600 11px ui-monospace,monospace;width:18px;height:18px;border-radius:4px;display:inline-flex;align-items:center;justify-content:center;color:#fff;background:var(--blue)}',
  '.st.added{background:var(--green)}.st.deleted{background:var(--red)}.st.renamed{background:var(--amber)}',
  '.diff{margin:0;padding:6px 0;border-top:1px solid var(--line);font:12px/1.5 ui-monospace,monospace;overflow-x:auto;tab-size:4}',
  '.diff span{display:block;padding:0 12px;white-space:pre;min-height:1.5em}.diff .a{background:rgba(47,125,79,.16)}.diff .d{background:rgba(185,58,50,.16)}.diff .h{color:var(--blue);background:rgba(44,98,168,.08)}.diff .m{color:var(--dim)}',
  '.empty{color:var(--dim);padding:26px 0}footer{color:var(--dim);font-size:12px;padding:0 28px 24px}',
  '.back{margin-top:8px;color:var(--amber);font-weight:600}',
  '.v-pass{color:var(--green)}.v-fail{color:var(--red)}.v-stop{color:var(--red);font-weight:600}',
  'nav{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}nav a{text-decoration:none;color:var(--ink)}',
  '.run{border:1px solid var(--line);border-radius:12px;margin:18px 0;padding:0 18px 18px}',
  '.run>summary{cursor:pointer;padding:14px 0 6px;font-size:16px;font-weight:650;display:flex;gap:10px;align-items:center}',
  '.chip.done{color:var(--green);border-color:var(--green)}.chip.stopped{color:var(--red);border-color:var(--red)}',
].join('\n')

const stepsHtml = (run: Run | null, stages: readonly StageDef[]): string => {
  const steps = stepsOf(run, stages)
  const now = stepOf(run, steps)
  const isStopped = run?.phase === 'stopped'

  return steps.map((step, index) => {
    const state = index < now || run?.phase === 'done' ? 'done' : index === now ? (isStopped ? 'halt' : 'now') : ''

    return '<span class="step ' + state + '">' + esc(step) + (index === now && isStopped ? ' (stopped)' : '') + '</span>'
  }).join('<span class="sub">&rarr;</span>')
}

const barHtml = (tasks: readonly Task[]): string => {
  if (tasks.length === 0) {
    return ''
  }

  const share = (column: Column): number =>
    (100 * tasks.filter(task => columnOf(task) === column).length) / tasks.length

  return (
    '<div class="bar">' +
    '<i class="g" style="width:' + share('passing') + '%"></i>' +
    '<i class="r" style="width:' + share('failing') + '%"></i>' +
    '<i class="b" style="width:' + share('blocked') + '%"></i>' +
    '<i class="w" style="width:' + (share('working') + share('ready')) + '%"></i>' +
    '</div>'
  )
}

const cardHtml = (task: Task): string =>
  '<div class="card ' + columnOf(task) + '">' +
  '<div class="id">' + esc(task.id) + '</div>' +
  '<div class="title">' + esc(task.title) + '</div>' +
  '<div class="chips">' +
  Object.entries(task.sides).map(([team, side]) => '<span class="chip ' + side + '">' + esc(team) + ': ' + side + '</span>').join('') +
  // How many times the task was sent back to its teams: returns cap the run, not the task.
  (task.rounds > 0 ? '<span class="chip">round ' + task.rounds + '</span>' : '') +
  '</div>' +
  (task.note === '' ? '' : '<div class="note">' + esc(task.note) + '</div>') +
  '</div>'

const workersHtml = (workers: readonly Worker[], now: number): string =>
  workers.length === 0
    ? ''
    : '<table><tr><th>Agent</th><th>Team</th><th>Stage</th><th>Tasks</th><th>Status</th><th>Time</th></tr>' +
      workers
        .map(
          worker =>
            '<tr><td>' + esc(worker.label) + '</td><td>' + esc(worker.team) + '</td><td>' + esc(worker.stage) + '</td><td>' + esc(worker.taskIds.join(', ')) + '</td>' +
            '<td><span class="dot ' + worker.status + '"></span>' + worker.status + (worker.runs > 1 ? ' (run ' + worker.runs + ')' : '') + '</td>' +
            '<td>' + ago((worker.endedAt ?? now) - worker.startedAt) + '</td></tr>',
        )
        .join('') +
      '</table>'

const LETTER = { added: 'A', deleted: 'D', renamed: 'R', modified: 'M' } as const

const fileHtml = (runId: string, file: BoardChange): string =>
  // The id is the file's own in its run, so a page that loads itself again finds which ones were open.
  '<details class="file" id="' + esc('f:' + runId + '/' + file.path) + '"><summary>' +
  '<span class="st ' + file.status + '" title="' + file.status + '">' + LETTER[file.status] + '</span>' +
  '<code>' + (file.from === '' ? '' : esc(file.from) + ' &rarr; ') + esc(file.path) + '</code>' +
  (file.owner === null ? '' : '<span class="chip">' + esc(file.owner) + '</span>') +
  file.taskIds.map(id => '<span class="chip">' + esc(id) + '</span>').join('') +
  '<span class="counts"><span class="plus">+' + file.added + '</span> <span class="minus">&minus;' + file.removed + '</span></span>' +
  '</summary><pre class="diff">' +
  (file.isBinary ? '<span class="m">Binary file.</span>' : '') +
  file.lines
    .map(line => {
      const kind = line.startsWith('@@') ? 'h' : line.startsWith('+') ? 'a' : line.startsWith('-') ? 'd' : line.startsWith('\\') ? 'm' : ''

      return '<span' + (kind === '' ? '' : ' class="' + kind + '"') + '>' + esc(line) + '</span>'
    })
    .join('') +
  (file.hidden === 0 ? '' : '<span class="m">&hellip; ' + file.hidden + ' more lines</span>') +
  '</pre></details>'

const changesHtml = (changes: Changes | undefined, run: Run, now: number): string => {
  if (changes === undefined) {
    return ''
  }

  const added = changes.files.reduce((sum, file) => sum + file.added, 0)
  const removed = changes.files.reduce((sum, file) => sum + file.removed, 0)

  return (
    '<h2>Changes</h2>' +
    (changes.files.length === 0
      ? '<div class="sum">Nothing has changed in the working tree since the run started (read ' + ago(now - changes.at) + ' ago).</div>'
      : '<div class="sum">' + changes.files.length + ' file' + (changes.files.length === 1 ? '' : 's') + ' changed since the run started, ' +
        '<span class="plus">+' + added + '</span> <span class="minus">&minus;' + removed + '</span>, read ' + ago(now - changes.at) + ' ago' +
        (changes.isCut ? '; the diff is long and the board shows its start (' + esc(run.id) + '/changes.diff has it)' : '') + '.</div>' +
        changes.files.map(file => fileHtml(run.id, file)).join(''))
  )
}

/** The session's stack, the bottom first: each layer's branch, what it is stacked on, its last commit, its runs and its folder. */
const stackHtml = (stack: readonly Layer[], runs: readonly Run[]): string =>
  stack.length === 0
    ? ''
    : '<h2>Stack</h2><table><tr><th>Layer</th><th>Branch</th><th>Stacked on</th><th>Last commit</th><th>Runs</th><th>Folder</th></tr>' +
      stack
        .map(
          layer =>
            '<tr><td>' + esc(layer.name) + (runs.some(run => run.phase === 'running' && run.layer === layer.name) ? ' <span class="chip working">run under way</span>' : '') + '</td>' +
            '<td><code>' + esc(layer.branch) + '</code></td><td>' + esc(belowOf(layer)) + '</td>' +
            '<td>' + (layer.commit === '' ? 'none yet' : '<code>' + esc(layer.commit.slice(0, 7)) + '</code>') + '</td>' +
            '<td>' + esc(layer.runs.join(', ')) + '</td><td><code>' + esc(layer.path) + '</code></td></tr>',
        )
        .join('') +
      '</table>'

/** What became of a pass, in a word or two. */
const passState = (pass: Pass): string =>
  pass.verdict === 'pass' ? 'passed' : pass.verdict === 'fail' ? 'failed' : pass.verdict === 'stop' ? 'stopped the run' : pass.state === 'over' ? 'cut short' : pass.state === 'asking' ? 'waiting for the lead' : 'at work'

/** Each time a stage worked, in order: what it came to, where it sent the run, and its report's start. */
const passesHtml = (run: Run): string =>
  run.passes.length === 0
    ? ''
    : '<h2>Stages</h2><table><tr><th>Stage</th><th>Came from</th><th>Result</th><th>Then</th><th>Report</th></tr>' +
      run.passes
        .map(pass => {
          const verdict = pass.verdict === null ? '' : ' v-' + pass.verdict

          return (
            '<tr><td>' + esc(pass.stage) + '</td><td>' + esc(pass.from === '' ? '' : 'sent back by ' + pass.from) + '</td>' +
            '<td class="' + verdict.trim() + '">' + passState(pass) + '</td><td>' + esc(pass.outcome) + '</td>' +
            '<td>' + esc(pass.report.slice(0, 600)) + (pass.report.length > 600 ? '&hellip;' : '') + '</td></tr>'
          )
        })
        .join('') +
      '</table>'

/** A run's name on the board: its layer, or its id where it has none. */
const runName = (run: Run): string => (run.layer === '' ? run.id : run.layer)

/**
 * One run, as a block that opens and closes: where it is, its tasks, its
 * questions, what it changed, its agents, its stages and its activity.
 */
const runHtml = (data: BoardData, run: Run, isOpen: boolean): string => {
  const { now } = data
  const tasks = run.tasks
  const green = tasks.filter(task => task.verdict === 'green').length
  const open = run.questions.filter(question => question.answer === null)
  const back = returnOf(run)
  const state = run.phase === 'running' ? 'working' : run.phase

  const head =
    '<div class="sub">' +
    'Run <b>' + esc(run.id) + '</b> &middot; spec <b>' + esc(run.specPath) + '</b>' +
    (run.layer === '' ? '' : ' &middot; layer <b>' + esc(run.layer) + '</b> on the branch <b>' + esc(run.branch) + '</b>') +
    ' &middot; ' + (tasks.length === 0 ? 'no task: it builds nothing' : '<b>' + green + '/' + tasks.length + '</b> tasks green') +
    (run.tests === null ? '' : ' &middot; last tests ' + (run.tests.exitCode === 0 ? 'passed' : run.tests.exitCode === null ? 'did not finish' : 'failed (exit ' + run.tests.exitCode + ')') + ', ' + ago(now - run.tests.at) + ' ago') +
    (open.length === 0 ? '' : ' &middot; <b>' + open.length + ' question' + (open.length === 1 ? '' : 's') + ' waiting</b>') +
    '</div>' +
    '<div class="steps">' + stepsHtml(run, run.stages) + '</div>' +
    (back === undefined ? '' : '<div class="back">&#8634; ' + esc(returnLine(back)) + '</div>') +
    barHtml(tasks)

  const board =
    tasks.length === 0
      ? '<div class="empty">This run has no task: it started from the spec alone.</div>'
      : '<div class="board">' +
        COLUMNS.map(column => {
          const cards = tasks.filter(task => columnOf(task) === column.id)

          return (
            '<div class="col"><h3><span>' + column.title + '</span><span>' + cards.length + '</span></h3>' +
            cards.map(cardHtml).join('') + '</div>'
          )
        }).join('') +
        '</div>'

  const questions =
    run.questions.length === 0
      ? ''
      : '<h2>Questions</h2>' +
        run.questions
          .map(
            question =>
              '<div class="q' + (question.answer === null ? '' : ' answered') + '"><b>' + esc(question.id) + '</b> ' + esc(question.text) +
              '<div class="a">' + (question.answer === null ? 'Waiting for the lead, ' + ago(now - question.askedAt) + '.' : esc(question.answer)) + '</div></div>',
          )
          .join('')

  const log =
    run.log.length === 0
      ? ''
      : '<h2>Activity</h2><div class="log">' +
        [...run.log]
          .reverse()
          .slice(0, 80)
          .map(entry => {
            const line = '<span>' + ago(now - entry.at) + ' ago</span>' + esc(entry.text)
            const key = run.id + '/' + (entry.detail ?? '')
            const given = entry.detail === undefined ? '' : data.messages[key] ?? ''

            // An entry that started or woke an agent opens on what the agent was given, a report on its text.
            return given === ''
              ? '<div>' + line + '</div>'
              : '<details id="' + esc('m:' + key) + '"><summary>' + line + '</summary><pre>' + esc(given.slice(0, 40_000)) + (given.length > 40_000 ? '\n[cut]' : '') + '</pre></details>'
          })
          .join('') +
        '</div>'

  return (
    '<details class="run" id="' + esc('r:' + run.id) + '"' + (isOpen ? ' open' : '') + '>' +
    '<summary>' + esc(runName(run)) + ' <span class="chip ' + state + '">' + (run.phase === 'running' ? 'under way' : run.phase) + '</span></summary>' +
    head +
    '<h2>Tasks</h2>' + board +
    questions +
    changesHtml(data.changes[run.id], run, now) +
    (run.workers.length > 0 ? '<h2>Agents</h2>' + workersHtml(run.workers, now) : '') +
    passesHtml(run) + log +
    '</details>'
  )
}

/**
 * The whole page: its data is inline, and it loads itself again on a timer.
 * The stack on top, then the runs, those under way first and open, then
 * those that ended, the latest first; the last to end is open when none is
 * under way.
 */
export const renderBoard = (data: BoardData): string => {
  const { runs, design, focus } = data
  const subject = focus === null ? '' : (focus.ref === '' ? '' : focus.ref + ' ') + focus.title
  const going = runs.filter(run => run.phase === 'running')
  const ended = runs.filter(run => run.phase !== 'running').reverse()
  const order = [...going, ...ended]

  const header =
    '<header><h1>atelier' + (subject === '' ? '' : '<small>' + esc(subject) + '</small>') + '</h1>' +
    '<div class="sub">' +
    (runs.length === 0
      ? data.isEnabled ? 'Design under way with the lead; no run yet.' : 'atelier is off in this session.'
      : (going.length === 0 ? 'No run under way' : '<b>' + going.length + '</b> run' + (going.length === 1 ? '' : 's') + ' under way') +
        (ended.length === 0 ? '' : ' &middot; ' + ended.length + ' that ended') +
        (data.isEnabled ? '' : ' &middot; atelier is off in this session')) +
    '</div>' +
    (runs.length === 0
      ? '<div class="steps">' + stepsHtml(null, data.stages ?? DEFAULT_CONFIG.stages) + '</div>'
      : // Each run's block is a link away.
        '<nav>' + order.map(run => '<a href="#' + esc('r:' + run.id) + '" class="chip ' + (run.phase === 'running' ? 'working' : run.phase) + '">' + esc(runName(run)) + '</a>').join('') + '</nav>') +
    '</header>'

  // The page comes back as it was left: its scroll and which blocks were
  // open or closed. It does not load itself again while text is selected in it.
  const script =
    '(function(){var s=sessionStorage,k="atelier-scroll",o="atelier-details";' +
    'var m=JSON.parse(s.getItem(o)||"{}");for(var i in m){var d=document.getElementById(i);if(d)d.open=m[i]}' +
    'var y=s.getItem(k);if(y)window.scrollTo(0,Number(y));' +
    'setInterval(function(){if(String(window.getSelection())!=="")return;' +
    'var n={};[].forEach.call(document.querySelectorAll("details[id]"),function(d){n[d.id]=d.open});s.setItem(o,JSON.stringify(n));' +
    's.setItem(k,String(window.scrollY));location.reload()},' + Math.round(data.refreshSeconds * 1000) + ')})()'

  return (
    '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>atelier' + (subject === '' ? '' : ' - ' + esc(subject)) + '</title><style>\n' + CSS + '\n</style></head><body>' +
    header + '<main>' +
    stackHtml(data.stack ?? [], runs) +
    (design.length > 0 ? '<h2>Design</h2>' + workersHtml(design, data.now) : '') +
    (runs.length === 0 ? '<div class="empty">The board fills in when the lead starts a run.</div>' : '') +
    order.map(run => runHtml(data, run, run.phase === 'running' || (going.length === 0 && run === ended[0]))).join('') +
    '</main><footer>Reloads every ' + data.refreshSeconds + ' s while the session writes it.</footer>' +
    '<script>' + script + '</script></body></html>\n'
  )
}
