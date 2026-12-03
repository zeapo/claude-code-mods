import type { Focus, Phase, Run, Task, Worker } from '../types'

export type BoardData = {
  run: Run | null
  /** The agents of the design stage. */
  design: readonly Worker[]
  focus: Focus | null
  isEnabled: boolean
  /** The time the board was written, on the clock the run's times are from. */
  now: number
  refreshSeconds: number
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

/** The steps the band and the board both show; a run that was stopped stays at its last. */
export const STEPS = ['design', 'build', 'review', 'done'] as const

export type Step = (typeof STEPS)[number]

export const stepOf = (run: Run | null): Step => {
  if (run === null) {
    return 'design'
  }

  const byPhase: Record<Phase, Step> = { build: 'build', review: 'review', done: 'done', stopped: 'build' }

  return byPhase[run.phase]
}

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
  '.empty{color:var(--dim);padding:26px 0}footer{color:var(--dim);font-size:12px;padding:0 28px 24px}',
].join('\n')

const stepsHtml = (run: Run | null): string => {
  const now = STEPS.indexOf(stepOf(run))
  const isStopped = run?.phase === 'stopped'

  return STEPS.map((step, index) => {
    const state = index < now || run?.phase === 'done' ? 'done' : index === now ? (isStopped ? 'halt' : 'now') : ''

    return '<span class="step ' + state + '">' + step + (index === now && isStopped ? ' (stopped)' : '') + '</span>'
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

const cardHtml = (task: Task, run: Run): string =>
  '<div class="card ' + columnOf(task) + '">' +
  '<div class="id">' + esc(task.id) + '</div>' +
  '<div class="title">' + esc(task.title) + '</div>' +
  '<div class="chips">' +
  Object.entries(task.sides).map(([team, side]) => '<span class="chip ' + side + '">' + esc(team) + ': ' + side + '</span>').join('') +
  (task.rounds > 0 ? '<span class="chip">round ' + task.rounds + '/' + run.maxRounds + '</span>' : '') +
  '</div>' +
  (task.note === '' ? '' : '<div class="note">' + esc(task.note) + '</div>') +
  '</div>'

const workersHtml = (workers: readonly Worker[], now: number): string =>
  workers.length === 0
    ? ''
    : '<table><tr><th>Agent</th><th>Team</th><th>Tasks</th><th>Status</th><th>Time</th></tr>' +
      workers
        .map(
          worker =>
            '<tr><td>' + esc(worker.label) + '</td><td>' + esc(worker.team) + '</td><td>' + esc(worker.taskIds.join(', ')) + '</td>' +
            '<td><span class="dot ' + worker.status + '"></span>' + worker.status + (worker.runs > 1 ? ' (run ' + worker.runs + ')' : '') + '</td>' +
            '<td>' + ago((worker.endedAt ?? now) - worker.startedAt) + '</td></tr>',
        )
        .join('') +
      '</table>'

/** The whole page: its data is inline, and it loads itself again on a timer. */
export const renderBoard = (data: BoardData): string => {
  const { run, design, focus, now } = data
  const subject = focus === null ? '' : (focus.ref === '' ? '' : focus.ref + ' ') + focus.title
  const tasks = run?.tasks ?? []
  const green = tasks.filter(task => task.verdict === 'green').length
  const open = run?.questions.filter(question => question.answer === null) ?? []

  const header =
    '<header><h1>atelier' + (subject === '' ? '' : '<small>' + esc(subject) + '</small>') + '</h1>' +
    '<div class="sub">' +
    (run === null
      ? data.isEnabled ? 'Design under way with the lead; no run yet.' : 'atelier is off in this session.'
      : 'Run <b>' + esc(run.id) + '</b> &middot; spec <b>' + esc(run.specPath) + '</b> &middot; <b>' + green + '/' + tasks.length + '</b> tasks green' +
        (run.tests === null ? '' : ' &middot; last tests ' + (run.tests.exitCode === 0 ? 'passed' : run.tests.exitCode === null ? 'did not finish' : 'failed (exit ' + run.tests.exitCode + ')') + ', ' + ago(now - run.tests.at) + ' ago') +
        (open.length === 0 ? '' : ' &middot; <b>' + open.length + ' question' + (open.length === 1 ? '' : 's') + ' waiting</b>')) +
    '</div>' +
    '<div class="steps">' + stepsHtml(run) + '</div>' + barHtml(tasks) + '</header>'

  const board =
    run === null
      ? '<div class="empty">The board fills in when the lead starts a run.</div>'
      : '<div class="board">' +
        COLUMNS.map(column => {
          const cards = tasks.filter(task => columnOf(task) === column.id)

          return (
            '<div class="col"><h3><span>' + column.title + '</span><span>' + cards.length + '</span></h3>' +
            cards.map(task => cardHtml(task, run)).join('') + '</div>'
          )
        }).join('') +
        '</div>'

  const questions =
    run === null || run.questions.length === 0
      ? ''
      : '<h2>Questions</h2>' +
        run.questions
          .map(
            question =>
              '<div class="q' + (question.answer === null ? '' : ' answered') + '"><b>' + esc(question.id) + '</b> ' + esc(question.text) +
              '<div class="a">' + (question.answer === null ? 'Waiting for the lead, ' + ago(now - question.askedAt) + '.' : esc(question.answer)) + '</div></div>',
          )
          .join('')

  const reviews =
    run === null || run.reviews.length === 0
      ? ''
      : '<h2>Reviews</h2><table><tr><th>Reviewer</th><th>Status</th><th>Report</th></tr>' +
        run.reviews
          .map(review => '<tr><td>' + esc(review.label) + '</td><td>' + esc(review.status) + '</td><td>' + esc(review.text.slice(0, 600)) + (review.text.length > 600 ? '&hellip;' : '') + '</td></tr>')
          .join('') +
        '</table>'

  const log =
    run === null || run.log.length === 0
      ? ''
      : '<h2>Activity</h2><div class="log">' +
        [...run.log].reverse().slice(0, 80).map(entry => '<div><span>' + ago(now - entry.at) + ' ago</span>' + esc(entry.text) + '</div>').join('') +
        '</div>'

  const script =
    '(function(){var k="atelier-scroll";var y=sessionStorage.getItem(k);if(y)window.scrollTo(0,Number(y));' +
    'setTimeout(function(){sessionStorage.setItem(k,String(window.scrollY));location.reload()},' + Math.round(data.refreshSeconds * 1000) + ')})()'

  return (
    '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>atelier' + (subject === '' ? '' : ' - ' + esc(subject)) + '</title><style>\n' + CSS + '\n</style></head><body>' +
    header + '<main>' +
    '<h2>Tasks</h2>' + board +
    questions +
    (run !== null && run.workers.length > 0 ? '<h2>Agents</h2>' + workersHtml(run.workers, now) : '') +
    (design.length > 0 ? '<h2>Design</h2>' + workersHtml(design, now) : '') +
    reviews + log +
    '</main><footer>Reloads every ' + data.refreshSeconds + ' s while the session writes it.</footer>' +
    '<script>' + script + '</script></body></html>\n'
  )
}
