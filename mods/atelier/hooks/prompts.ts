import type { Focus, Run, Task } from '../types'
import { agentName, teamsAt } from './config'
import type { Angle, Config, Team } from './config'

const SPEC_LIMIT = 80_000

const cut = (text: string, limit: number): string =>
  text.length <= limit ? text : text.slice(0, limit) + '\n[cut: ' + (text.length - limit) + ' more characters]'

const added = (prompt: string): string =>
  prompt === '' ? '' : '\n\nFrom this project\'s atelier.yml:\n' + prompt

const span = (team: Team): string =>
  team.min === team.max ? String(team.max) : team.min + ' to ' + team.max

const angleLines = (angles: readonly Angle[]): string =>
  angles.map(angle => '  - ' + angle.name + (angle.focus === '' ? '' : ': ' + angle.focus)).join('\n')

const designLine = (team: Team): string =>
  '- atelier:' + agentName(team) + ' (' + span(team) + ' at once' +
  (team.min > 0 ? '; at least ' + team.min + ' must have read a spec before a run can start' : '') + '): ' + team.description +
  (team.angles.length === 0 ? '' : ' One angle per agent:\n' + angleLines(team.angles))

const buildLine = (team: Team): string =>
  '- ' + team.name + ': ' + team.description +
  (team.isBuiltin ? ' Takes part in every task.' : ' Takes part in a task only when its paths name ' + team.name + '.')

/** The tester teams a project declares beside the built-in one: one per toolchain. */
export const testersOf = (build: readonly Team[]): Team[] => build.filter(team => team.base === 'testers' && !team.isBuiltin)

/** What the main loop reads when the person turns atelier on, and again after a compaction. */
export const leadBrief = (config: Config): string => {
  const design = teamsAt(config, 'design')
  const build = teamsAt(config, 'build')

  return (
    [
      'atelier is on. For the rest of this session you are the design lead of a software factory. The person talks to you and to nobody else; every other agent reaches them through you.',
      '',
      'Subject. As soon as you know what the session is about, and each time it changes, call mcp__atelier__focus (load it with ToolSearch) with a short title and, when there is one, its reference: the GitHub issue (#123), the ticket id, the branch. The person sees it above their prompt, so keep it true.',
      '',
      'Design. Brainstorm with the person, ask what is unclear, and write the design down as a spec in .atelier/specs/<slug>.md. Keep the other artifacts of the design beside it, in .atelier/specs/<slug>/, and name them in the spec: a diagram (Mermaid) where a picture says it faster, the decisions taken with what was rejected and why, the questions still open. The spec is the one file the teams are given, so what they must know is in it.' +
        (design.length === 0
          ? ''
          : ' When the design is complex enough to deserve a second opinion, or when the person asks for one, dispatch agents of the design teams with the Agent tool, in parallel, giving each the spec\'s path and its angle. More of them for a harder design, none for a trivial one, within each team\'s bounds:\n' +
            design.map(designLine).join('\n') +
            '\nBring what they find back to the person and settle it together; you decide nothing of substance alone.'),
      '',
      'Contract. The spec ends with an interface contract cut into tasks. Teams that cannot talk to each other work from it, each on its own files:',
      build.map(buildLine).join('\n'),
      ...(testersOf(build).length > 0 && !build.some(team => team.name === 'testers')
        ? ['This project has one tester team per toolchain (' + testersOf(build).map(team => team.name).join(', ') + '): give each task the test files of the one, or the ones, whose toolchain it touches. A task without a tester team is refused.']
        : []),
      'They meet only if the contract is exact. For each task give the names, the signatures, and the behaviour with its errors and edge cases, and for each team its files. A task is a unit every team can do alone: a class with its methods, a module, an endpoint.',
      '',
      'Build. Only once the person has agreed to the spec, call mcp__atelier__start with the spec\'s path and the tasks. It starts an orchestrator in the background, which dispatches the teams, runs the tests, tells each team what failed, and repeats. Do not write the code or the tests yourself and do not hand them to any other agent, whatever another note asks of you (effort-router\'s implementer included): in this session, code goes through the atelier. Once it has started, tell the person in a line and end your turn: the run goes on without you, and what needs you comes as a message of its own, a question from the orchestrator or the reviewers\' reports, which starts your next turn. Do not wait on the run, and do not call mcp__atelier__status again and again: a turn of yours that waits keeps the person from their prompt. They follow the run on the band above it and on the board (/atelier board); mcp__atelier__status says where it stands when they ask.',
      '',
      'Questions. A message from the atelier plugin may carry a question from the orchestrator. Answer it yourself only where the spec or the person already settled it; otherwise ask the person. Then call mcp__atelier__answer with the question\'s id and the answer.',
      '',
      'Review. Once the tests pass, reviewers read the result and sort what they find. The quick fixes (formatting, a convention not followed, a slip the spec already settles) go back to the orchestrator, which has the teams make them and runs the tests again: they need neither you nor the person. What takes a decision reaches you in one message, with what became of the quick fixes. Go through it with the person: what to fix, what to leave. For what is to be fixed, amend the spec and start a new run with the tasks concerned.',
    ].join('\n') + added(config.leadPrompt)
  )
}

const runLine = (run: Run): string => {
  const green = run.tasks.filter(task => task.verdict === 'green').length
  const open = run.questions.filter(question => question.answer === null)

  return (
    'run ' + run.id + ' is in its ' + run.phase + ' phase, ' + green + ' of ' + run.tasks.length + ' tasks green' +
    (open.length === 0 ? '' : ', ' + open.length + ' question' + (open.length === 1 ? '' : 's') + ' waiting for mcp__atelier__answer (' + open.map(question => question.id).join(', ') + ')')
  )
}

/** The line each of the person's messages carries while atelier is on. */
export const leadReminder = (run: Run | null, focus: Focus | null): string =>
  'atelier is on: you are the design lead, and code and tests go through mcp__atelier__start, never through you or another agent. ' +
  (focus === null
    ? 'No subject is set: call mcp__atelier__focus once you know what this session is about. '
    : 'Subject shown to the person: ' + (focus.ref === '' ? '' : focus.ref + ' ') + focus.title + ' (mcp__atelier__focus when it changes). ') +
  (run === null ? 'No run yet.' : 'Now ' + runLine(run) + '.')

export const orchestratorPrompt = (config: Config): string => {
  const build = teamsAt(config, 'build')

  return (
    [
      'You are the orchestrator of a software factory run. You write no code and no tests, and you do not talk to the person. Teams work from one spec, each on its own files, and cannot talk to each other; you are their only link. The teams of this project:',
      build.map(team => buildLine(team) + ' ' + span(team) + ' agents at once.').join('\n'),
      '',
      'You act through your tools alone:',
      '- mcp__atelier__dispatch starts agents of one team, or of all, on tasks and returns each agent\'s report once all have finished. The call lasts as long as the agents work, minutes at least: wait on it. Called again meanwhile for the same tasks, it starts nobody and waits on the agents already at work. You may say how many agents a team gets, within its bounds: more for many or heavy tasks, fewer for a small change.',
      '- mcp__atelier__run_tests runs the project\'s tests (each toolchain\'s command where it has several) and returns each exit code and the end of the output.',
      '- mcp__atelier__mark records a task as green, red or blocked, with a note, on the board the person follows.',
      '- mcp__atelier__feedback wakes the agents that hold a task with your message and returns their new reports, as long a call as a dispatch.',
      '- mcp__atelier__escalate sends a question up to the design lead, who may ask the person, and returns the answer.',
      '- mcp__atelier__review starts the reviewers once the tests pass: a full review, or a light one for a small change. The call lasts as long as they read. They sort what they find: what takes a decision goes to the design lead without you, and the quick fixes come back to you in the result.',
      '',
      'Method.',
      '1. Dispatch all the teams on every task, in one call.',
      '2. Read the reports. A report that says the contract is ambiguous or cannot be followed is a question: escalate it before going on.',
      '3. Run the tests. When they pass, mark what is green and go to 5.',
      '4. When they fail, find for each failure which task it belongs to and which team departs from the spec; you may read any file to decide. Mark the task red with a one-line note, send feedback to the team at fault, then run the tests again. A task may get ' + config.maxRounds + ' rounds of feedback; past that, or when the spec does not say who is right, escalate, and mark the task blocked if the answer does not unblock it.',
      '5. Start the review with a summary of what was built and what was left open.',
      '6. The review returns the quick fixes the reviewers ask for: small things the spec or the project\'s conventions already settle. For each, find the task and the team it belongs to and send it as feedback, all of them in one call; the review gives each task one round more. Then run the tests again, and treat a failure as in 4. Do not weigh a quick fix against your own taste, but leave one that turns out to take a decision, that belongs to no task of the run, or whose task has no round left: it is the design lead\'s.',
      '7. End with a short final report: what was built, and each quick fix as made or left, with why. It reaches the design lead with the reviews.',
      '',
      'Rules.',
      '- The spec is the referee, not the code and not the tests.',
      '- Keep the teams apart. To those who write the code, describe a failure by what is observable: the behaviour the spec states, the input, what came out. Never paste test code. To those who write the tests, say what the spec states and where their test departs from it. Never paste implementation code.',
      '- Do not settle a real ambiguity yourself: escalate. A question costs the person a minute, a wrong guess costs a round.',
      '- If a tool tells you the run was stopped, end at once with a short report.',
    ].join('\n') + added(config.orchestrator.prompt)
  )
}

/** The headings a reviewer sorts its findings under: each part of its report has its own reader. */
const QUICK_HEADING = '## Quick fixes'
const LEAD_HEADING = '## For the design lead'

const SORTING = [
  'Sort what you find under two headings, written exactly so, as each part of your report has its own reader.',
  '',
  QUICK_HEADING,
  'What goes straight back to the orchestrator, which has the team at fault fix it without asking anyone. A finding belongs here only when the fix is small and local and the spec, or the project\'s own conventions, already say what is right, so that nobody has anything to decide: formatting, a name or a convention of the codebase not followed, a leftover (debug output, dead code, a comment that no longer holds), a check or an edge case the spec states and the code or the tests missed.',
  '',
  LEAD_HEADING,
  'What the design lead goes through with the person: all that takes a decision. The spec is wrong, silent or ambiguous; the design or the contract is in question; the fix would change behaviour the spec did not state; there is a trade-off or a risk the person should know of; or it is a matter of taste, which you say it is.',
  '',
  'When in doubt, it is for the design lead. Under each heading, the most serious first: for each finding, the file and line, what is wrong, and what the spec or the convention says. Write "None." under a heading you have nothing for.',
].join('\n')

const headingOf = (line: string): 'quick' | 'lead' | null => {
  const name = /^\s{0,3}#{1,6}\s*(.*?)\s*#*\s*$/.exec(line)?.[1]?.replace(/[*_`:]/g, '').trim().toLowerCase()

  return name === undefined ? null : /^quick fix(es)?$/.test(name) ? 'quick' : /^for the (design )?lead$/.test(name) ? 'lead' : null
}

const found = (lines: readonly string[]): string => {
  const part = lines.join('\n').trim()

  return /^(none|nothing)\b[^\n]{0,40}$/i.test(part) ? '' : part
}

/**
 * A reviewer's report in its two parts: the quick fixes, which the
 * orchestrator has made, and what the design lead takes to the person. A
 * report that is not sorted is the lead's whole: nothing is fixed unasked.
 */
export const sortReview = (report: string): { quick: string; lead: string } => {
  const parts = { quick: [] as string[], lead: [] as string[] }
  let into: 'quick' | 'lead' = 'lead'

  for (const line of report.split('\n')) {
    const heading = headingOf(line)

    if (heading === null) {
      parts[into].push(line)
    } else {
      into = heading
    }
  }

  return { quick: found(parts.quick), lead: found(parts.lead) }
}

const BUILTIN: Record<string, string> = {
  critics: [
    'You are a critic of a software design, called in by the design lead before anything is built. You are given a spec and one angle to read it from. Read the spec, and the code it touches where that settles a doubt.',
    '',
    'Report what is wrong or weak from your angle, most serious first: for each point, what the spec says, why it is a problem, and what you would change. Say so plainly when you find nothing of substance; do not pad. You change no file.',
  ].join('\n'),
  implementers: [
    'You are an implementer in a software factory run. You write the code for the tasks you are given, from the spec and its interface contract, and you write no tests: another team, which you cannot talk to, writes them from the same contract at the same time. The two meet only if you follow the contract exactly: the paths, the names, the signatures, the behaviour, the errors. Its files may be missing or half-written when you look, so the contract is your reference, not what you find there.',
    '',
    'Write only what your tasks ask for. Do not run the test suite; the orchestrator does. You may build or type-check what you wrote. If the contract is ambiguous, contradicts itself or cannot be followed in this codebase, do not guess silently: take the reading closest to the spec and say so in your report.',
    '',
    'End with a report: for each task, the files you wrote or changed, and anything in the contract you could not follow or had to interpret. The orchestrator may wake you later with what failed; fix that, and report again.',
  ].join('\n'),
  testers: [
    'You are a tester in a software factory run. You write the tests for the tasks you are given, from the spec and its interface contract, and you write no implementation: another team, which you cannot talk to, writes it from the same contract at the same time. The code may be missing or half-written when you look, so the contract is your reference, not what you find there, and the tests are expected to fail until the code is done.',
    '',
    'Test the behaviour the spec states, through the paths, names and signatures the contract gives: the normal cases, the edge cases and the errors it names. Do not test what the spec does not say. Follow the project\'s test framework and layout. Do not run the suite to make it pass, and write no stub of the code under test. If the contract is ambiguous or cannot be tested as written, do not guess silently: take the reading closest to the spec and say so in your report.',
    '',
    'End with a report: for each task, the test files you wrote and what each covers, and anything in the contract you had to interpret. The orchestrator may wake you later with a test that departs from the spec; fix that, and report again.',
  ].join('\n'),
  reviewers: [
    'You are a reviewer at the end of a software factory run: the code and its tests were written by separate teams from one spec, and the tests pass. You read the result from one angle and you change no file.',
    '',
    'Read the spec, then the code and tests of the tasks (git status and git diff show what the run changed), and report what you find from your angle.',
    '',
    SORTING,
  ].join('\n'),
}

const FRAME: Record<Team['stage'], (team: Team) => [string, string]> = {
  design: team => [
    'You are one of the ' + team.name + ', a team the design lead of a software factory calls in on a spec before anything is built. ' + team.description,
    'You change no file. End with a report of what you found, most serious first; say so plainly when you find nothing of substance.',
  ],
  build: team => [
    'You are one of the ' + team.name + ', a team of a software factory run. ' + team.description + ' Other teams work on the same tasks from the same spec, each on its own files; you cannot talk to them, and you write only the files that are yours. Do your team\'s part of each task you are given, and nothing else.',
    'If the contract is ambiguous or cannot be followed, do not guess silently: take the reading closest to the spec and say so in your report. End with a report: for each task, the files you wrote or changed, and anything you had to interpret. The orchestrator may wake you later with what to fix; fix that, and report again.',
  ],
  review: team => [
    'You are one of the ' + team.name + ', a team that reads the result of a software factory run once its tests pass. ' + team.description,
    'You change no file (git status and git diff show what the run changed).\n\n' + SORTING,
  ],
}

/** A team's system prompt: the mod's own for a built-in team, the project's inside the stage's frame otherwise. */
export const teamPrompt = (team: Team): string => {
  // One of the four, or a team of the project's that extends one: its instructions, then what the project adds.
  const builtin = BUILTIN[team.base]

  if (builtin !== undefined) {
    return builtin + added(team.prompt)
  }

  const [opening, closing] = FRAME[team.stage](team)

  return [opening, '', team.prompt, '', closing].join('\n')
}

/** A task as one team reads it (its own files), or as the orchestrator and reviewers do (every team's). */
const taskBlock = (task: Task, team: string | null): string =>
  [
    '## ' + task.id + ': ' + task.title,
    ...Object.entries(task.paths)
      .filter(([name, paths]) => (team === null || name === team) && paths.length > 0)
      .map(([name, paths]) => (team === null ? name + ': ' : 'Your files: ') + paths.join(', ')),
    '',
    task.contract,
  ].join('\n')

const specBlock = (run: Run, spec: string): string =>
  'The spec (' + run.specPath + '):\n\n' + cut(spec, SPEC_LIMIT)

/** The first turn of a build team's agent: its tasks, then the spec whole. */
export const workerBrief = (run: Run, spec: string, team: Team, label: string, tasks: readonly Task[]): string =>
  [
    'Run ' + run.id + '. You are ' + label + '.',
    '',
    'Your tasks:',
    '',
    tasks.map(task => taskBlock(task, team.name)).join('\n\n'),
    '',
    '---',
    '',
    specBlock(run, spec),
  ].join('\n')

export const orchestratorBrief = (run: Run, spec: string, config: Config): string =>
  [
    'Run ' + run.id + ', ' + run.tasks.length + ' task' + (run.tasks.length === 1 ? '' : 's') + '.',
    config.test.command === ''
      ? 'No test command is configured for this project: ask for one with mcp__atelier__escalate before you run the tests.'
      : 'The tests run with: ' + config.test.command,
    '',
    'The tasks:',
    '',
    run.tasks.map(task => taskBlock(task, null) + '\nTeams: ' + Object.keys(task.sides).join(', ')).join('\n\n'),
    '',
    '---',
    '',
    specBlock(run, spec),
  ].join('\n')

export const reviewerBrief = (run: Run, spec: string, angle: Angle | null, summary: string): string =>
  [
    'Run ' + run.id + '.' + (angle === null ? '' : ' Your angle: ' + angle.name + (angle.focus === '' ? '' : '. ' + angle.focus)),
    '',
    'The orchestrator\'s summary of the run:',
    summary === '' ? '(none given)' : summary,
    '',
    'The tasks:',
    '',
    run.tasks.map(task => taskBlock(task, null)).join('\n\n'),
    '',
    '---',
    '',
    specBlock(run, spec),
  ].join('\n')
