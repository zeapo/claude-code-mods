import type { Focus, Layer, Pass, Run, StageDef, Task } from '../types'
import { belowOf, returnLine, returnOf } from './board'
import { DEFAULT_CONFIG, agentName, commandsOf, leadTeamsOf, runStagesOf, taskTeamsOf, teamsAt, writes } from './config'
import type { Angle, Config, Team } from './config'

const SPEC_LIMIT = 80_000
// What a stage's report, what it asks to fix and what it keeps weigh in what
// the next stages and the lead are given: the end of each, where it concludes.
const PART_LIMIT = 6_000

const cut = (text: string, limit: number): string =>
  text.length <= limit ? text : text.slice(0, limit) + '\n[cut: ' + (text.length - limit) + ' more characters]'

/** The end of a text, where a report or an output concludes, with what was cut said first. */
export const cutEnd = (text: string, limit: number): string =>
  text.length <= limit ? text : '[' + (text.length - limit) + ' characters cut]\n' + text.slice(-limit)

const added = (prompt: string): string =>
  prompt === '' ? '' : '\n\nFrom this project\'s atelier.yml:\n' + prompt

const span = (team: Team): string =>
  team.min === team.max ? String(team.max) : team.min + ' to ' + team.max

const plural = (count: number, word: string): string => count + ' ' + word + (count === 1 ? '' : 's')

/** Names as a sentence lists them: a, b and c. */
const listed = (names: readonly string[]): string =>
  names.length <= 1 ? (names[0] ?? '') : names.slice(0, -1).join(', ') + ' and ' + names.at(-1)

/** A description as the end of a sentence, or as a sentence of its own. */
const sentence = (text: string): string => text.trim().replace(/[.\s]*$/, '.')

/** Where a run stands, as the lead and the person read it: the stage it is at and a return under way, or how it ended. */
export const whereOf = (run: Run): string => {
  const back = returnOf(run)

  return run.phase === 'done' ? 'done' : run.phase === 'stopped' ? 'stopped at ' + run.stage : run.stage + (back === undefined ? '' : ' (' + returnLine(back) + ')')
}

/**
 * What a stage is for, as the lead, the orchestrators and the run's last
 * message name it: its description, but for the built-in review's own where
 * no command comes before it to make "once the tests pass" true.
 */
export const aboutOf = (stage: StageDef, stages: readonly StageDef[]): string => {
  const usual = DEFAULT_CONFIG.stages.find(item => item.name === stage.name)?.description
  const before = stages.slice(0, Math.max(0, stages.findIndex(item => item.name === stage.name)))

  return stage.isBuiltin && stage.name === 'review' && stage.description === usual && !before.some(item => item.mode === 'command') ? '' : stage.description
}

/**
 * What a stage of the run has before it: a stage whose teams write
 * (something is built), a command (the tests). Nothing for a stage the run
 * does not go through.
 */
const placeOf = (config: Config, name: string): { isBuilt: boolean; isTested: boolean } => {
  const order = runStagesOf(config)
  const before = order.slice(0, Math.max(0, order.findIndex(stage => stage.name === name)))

  return {
    isBuilt: before.some(stage => stage.mode !== 'command' && teamsAt(config, stage.name).some(writes)),
    isTested: before.some(stage => stage.mode === 'command'),
  }
}

/** The headings a report is sorted under, each part with its own reader. */
const FIX_HEADING = '## To fix'
const DECIDE_HEADING = '## To decide'

/** Whether a stage asks for its reports sorted: it sends back what is to fix, or keeps what takes a decision. */
export const isSorted = (stage: StageDef): boolean => stage.sendsBack !== null || stage.decisions !== null

/**
 * How what a stage finds is sorted: under the headings it declares, what is
 * to fix where it sends back, what takes a decision where it keeps that.
 * Empty for a stage that declares neither: its agents just report.
 */
export const sortingOf = (stage: StageDef): string => {
  const back = stage.sendsBack
  const fix =
    back === null
      ? []
      : [
          FIX_HEADING,
          'What goes back to ' + back.to + ' to be fixed, without asking anyone. A finding belongs here only when the spec, or the project\'s own conventions, already say what is right, so that nobody has anything to decide: a behaviour or an edge case the spec states and the work missed, a bug, a name or a convention of the codebase not followed, a leftover (debug output, dead code, a comment that no longer holds).',
        ]
  const decide =
    stage.decisions === null
      ? []
      : [
          DECIDE_HEADING,
          'What takes the person\'s decision, which ' +
            (stage.decisions === 'now' ? 'the design lead asks them before the run goes on' : 'reaches them through the design lead at the end of the run') +
            '. The spec is wrong, silent or ambiguous; the design or the contract is in question; the fix would change behaviour the spec did not state; there is a trade-off or a risk the person should know of; or it is a matter of taste, which you say it is.',
        ]

  if (fix.length === 0 && decide.length === 0) {
    return ''
  }

  const isBoth = fix.length > 0 && decide.length > 0

  return [
    isBoth
      ? 'Sort what you find under two headings, written exactly so, as each part of your report has its own reader.'
      : 'Put ' + (fix.length > 0 ? 'what is to fix' : 'what takes a decision') + ' under one heading, written exactly so, as it has its own reader; the rest of your report is read as it is.',
    '',
    ...fix,
    ...(isBoth ? [''] : []),
    ...decide,
    '',
    isBoth
      ? 'When in doubt, it is for the person. Under each heading, the most serious first: for each finding, the file and line, what is wrong, and what the spec or the convention says. Write "None." under a heading you have nothing for.'
      : 'The most serious first: for each finding, the file and line, what is wrong, and what the spec or the convention says. Write "None." under it when you have nothing for it.',
  ].join('\n')
}

const headingOf = (line: string): 'fix' | 'decide' | null => {
  const name = /^\s{0,3}#{1,6}\s*(.*?)\s*#*\s*$/.exec(line)?.[1]?.replace(/[*_`:]/g, '').trim().toLowerCase()

  // The headings of an earlier version are read as the same two.
  return name === undefined
    ? null
    : /^(to fix|quick fix(es)?)$/.test(name)
      ? 'fix'
      : /^(to decide|for the (design )?lead|for the person)$/.test(name)
        ? 'decide'
        : null
}

const found = (lines: readonly string[]): string => {
  const part = lines.join('\n').trim()

  return /^(none|nothing)\b[^\n]{0,40}$/i.test(part) ? '' : part
}

/**
 * A report in its parts: what is to fix, what takes a decision, and the
 * rest, which comes before the first of those headings. Nothing is to fix,
 * and nothing is kept for a decision, that the report does not put under its
 * heading.
 */
export const sortReport = (report: string): { fix: string; decide: string; rest: string } => {
  const parts = { fix: [] as string[], decide: [] as string[], rest: [] as string[] }
  let into: 'fix' | 'decide' | 'rest' = 'rest'

  for (const line of report.split('\n')) {
    const heading = headingOf(line)

    if (heading === null) {
      parts[into].push(line)
    } else {
      into = heading
    }
  }

  return { fix: found(parts.fix), decide: found(parts.decide), rest: parts.rest.join('\n').trim() }
}

/**
 * A report of a stage as the run keeps it: what is to fix where the stage
 * sends back, what takes a decision where it keeps that, and the rest. A
 * part the stage does not declare stays in the report, under its heading.
 */
export const partsOf = (stage: StageDef, text: string): { report: string; fix: string; decide: string } => {
  if (!isSorted(stage)) {
    return { report: text.trim(), fix: '', decide: '' }
  }

  const { fix, decide, rest } = sortReport(text)
  const isFixed = stage.sendsBack !== null
  const isKept = stage.decisions !== null

  return {
    report: [rest, isFixed || fix === '' ? '' : FIX_HEADING + '\n\n' + fix, isKept || decide === '' ? '' : DECIDE_HEADING + '\n\n' + decide].filter(part => part !== '').join('\n\n'),
    fix: isFixed ? fix : '',
    decide: isKept ? decide : '',
  }
}

const angleLines = (angles: readonly Angle[]): string =>
  angles.map(angle => '  - ' + angle.name + (angle.focus === '' ? '' : ': ' + angle.focus)).join('\n')

const designLine = (team: Team): string =>
  '- atelier:' + agentName(team) + ' (' + span(team) + ' at once' +
  (team.min > 0 ? '; at least ' + team.min + ' must have read a spec before a run can start' : '') + '): ' + team.description +
  (team.angles.length === 0 ? '' : ' One angle per agent:\n' + angleLines(team.angles))

const buildLine = (team: Team): string =>
  '- ' + team.name + ': ' + team.description +
  (team.isBuiltin ? ' Takes part in every task.' : ' Takes part in a task only when its paths name ' + team.name + '.')

/** A team of a stage as its orchestrator is told it: what it is for, whether it writes, how many agents. */
const teamLine = (team: Team): string =>
  '- ' + team.name + ': ' + team.description +
  (!writes(team) ? ' It reads, and writes nothing.' : team.isBuiltin ? ' Takes part in every task.' : ' Takes part in a task only when its paths name it.') +
  ' ' + span(team) + ' agents at once.'

/** The tester teams a project declares beside the built-in one: one per toolchain. */
export const testersOf = (teams: readonly Team[]): Team[] => teams.filter(team => team.base === 'testers' && !team.isBuiltin)

const THEN = {
  continue: 'the run goes on, and what is left reaches you in its last message',
  stop: 'the run stops',
  ask: 'you are asked whether to retry, continue or stop',
}

/** What a command stage runs, as the lead is told it. */
const commandText = (config: Config, stage: StageDef): string => {
  const commands = commandsOf(config, stage)

  return commands.length === 0 ? 'the project\'s test commands, none of which is known yet (test.command in .atelier/atelier.yml)' : commands.map(command => '`' + command + '`').join(', then ')
}

/** A stage of the run as the lead is told it: what it is for, who works in it, what it sends back and what it keeps. */
const stageLine = (config: Config, stage: StageDef): string => {
  const about = aboutOf(stage, config.stages)
  const teams = teamsAt(config, stage.name).map(team => team.name)
  const back = stage.sendsBack
  const who =
    stage.mode === 'command'
      ? 'Runs ' + commandText(config, stage) + '; it passes when that exits 0.'
      : stage.mode === 'orchestrated'
        ? 'An orchestrator splits the work among ' + listed(teams) + '.'
        : listed(teams) + (teams.length === 1 ? ' works' : ' work') + ' on it at once, each agent on the same input.'
  const returns =
    back === null
      ? stage.mode === 'command'
        ? ' When it fails the run stops: nothing in the run can fix it.'
        : ''
      : ' ' + (stage.mode === 'command' ? 'When it fails, its output goes back to ' : 'What it finds to fix goes back to ') + back.to + ', ' +
        (back.rounds === 1 ? 'once' : back.rounds + ' times') + ' at most; then ' + THEN[back.then] + '.'
  const keeps =
    stage.decisions === 'end'
      ? ' What takes a decision is kept for the run\'s last message.'
      : stage.decisions === 'now'
        ? ' What takes a decision comes to you at once, as a question, and the run waits for your answer.'
        : ''

  return '- ' + stage.name + (about === '' ? '' : ' (' + sentence(about).slice(0, -1) + ')') + ': ' + who + returns + keeps
}

/** Whether a stage of the run has teams that write: the code goes through the atelier. */
const isWrittenIn = (config: Config, stages: readonly StageDef[]): boolean =>
  stages.some(stage => stage.mode !== 'command' && teamsAt(config, stage.name).some(writes))

/** What the main loop reads when the person turns atelier on, and again after a compaction. */
export const leadBrief = (config: Config): string => {
  const design = leadTeamsOf(config)
  // What follows design, in order: written from it, as a workflow may end at design.
  const order = runStagesOf(config)
  const takers = taskTeamsOf(config)
  const asking = [
    ...(order.some(stage => stage.mode === 'orchestrated') ? ['from an orchestrator, on what the spec does not settle'] : []),
    ...(order.some(stage => stage.sendsBack?.then === 'ask') ? ['from a stage that still fails once its returns are used (answer retry, continue or stop first)'] : []),
    ...(order.some(stage => stage.decisions === 'now') ? ['from a stage that keeps what takes a decision until you answer'] : []),
  ]
  const started =
    'Once it has started, tell the person in a line and end your turn: the run goes on without you, and what needs you comes as a message of its own, a question or the run\'s last message, which starts your next turn. Do not wait on the run, and do not call mcp__atelier__status again and again: a turn of yours that waits keeps the person from their prompt. They follow the run on the band above it and on the board (/atelier board); mcp__atelier__status says where it stands when they ask.'

  return (
    [
      'atelier is on. For the rest of this session you are the design lead of a software factory. The person talks to you and to nobody else; every other agent reaches them through you.',
      '',
      'Subject. As soon as you know what the session is about, and each time it changes, call mcp__atelier__focus (load it with ToolSearch) with a short title and, when there is one, its reference: the GitHub issue (#123), the ticket id, the branch. The person sees it above their prompt, so keep it true.',
      '',
      'Design. Brainstorm with the person, ask what is unclear, and write the design down as a spec in .atelier/specs/<slug>.md. Keep the other artifacts of the design beside it, in .atelier/specs/<slug>/, and name them in the spec: a diagram (Mermaid) where a picture says it faster, the decisions taken with what was rejected and why, the questions still open. ' +
        (order.length === 0 ? 'The spec is what this workflow makes: nothing runs after it.' : 'The spec is the one file the teams are given, so what they must know is in it.') +
        (design.length === 0
          ? ''
          : ' When the design is complex enough to deserve a second opinion, or when the person asks for one, dispatch agents of the design teams with the Agent tool, in parallel, giving each the spec\'s path and its angle. More of them for a harder design, none for a trivial one, within each team\'s bounds:\n' +
            design.map(designLine).join('\n') +
            '\nBring what they find back to the person and settle it together; you decide nothing of substance alone.'),
      ...(config.leadArtifact
        ? [
            '',
            'Artifact. As soon as the person says what they want, publish the design as an artifact, a page they can open, comment on and share, when this session has a tool that publishes one: the spec so far, its diagrams, the decisions taken and the questions still open. Give the person its link, keep it up to date as the design changes, and read what they comment there. The spec file stays the one the teams are given. With no such tool, say so once and carry on in the conversation.',
          ]
        : []),
      ...(takers.length > 0
        ? [
            '',
            'Contract. The spec ends with an interface contract cut into tasks. Teams that cannot talk to each other work from it, each on its own files:',
            takers.map(buildLine).join('\n'),
            ...(testersOf(takers).length > 0 && !takers.some(team => team.name === 'testers')
              ? ['This project has one tester team per toolchain (' + testersOf(takers).map(team => team.name).join(', ') + '): give each task the test files of the one, or the ones, whose toolchain it touches. A task without a tester team is refused.']
              : []),
            'They meet only if the contract is exact. For each task give the names, the signatures, and the behaviour with its errors and edge cases, and for each team its files. A task is a unit every team can do alone: a class with its methods, a module, an endpoint.',
          ]
        : []),
      ...(order.length === 0
        ? []
        : [
            '',
            'Run. Only once the person has agreed to the spec, call mcp__atelier__start with the spec\'s path' +
              (takers.length > 0 ? ' and the tasks' : ' alone, and no tasks: no stage of this workflow hands out tasks') +
              '. The run goes through these stages in order, the atelier moving it from one to the next as a CI runner does:',
            order.map(stage => stageLine(config, stage)).join('\n'),
            (isWrittenIn(config, order)
              ? 'Do not write the code or the tests yourself and do not hand them to any other agent, whatever another note asks of you (effort-router\'s implementer included): in this session, code goes through the atelier. '
              : '') + started,
          ]),
      ...(order.length === 0 || !config.worktree.enabled
        ? []
        : [
            '',
            'Stack. Inside a git repository a run works in a git worktree of its own, on a branch of its own, while you stay in this folder: one run is one layer of this session\'s stack, one branch and one worktree. A new run makes a new layer on the layer made last; mcp__atelier__start\'s on names another layer to stack it on, or base for the session\'s own branch. To fix a layer, start a run with layer set to its name: it works in that layer\'s worktree again. When a run is done, atelier commits its work on the layer\'s branch, and it never pushes, opens a pull request or rebases. Push a branch or open a pull request only when the person asks. A rebase of a layer is done when the person asks for it: by you, with git in that layer\'s worktree, or by a run in that layer when it takes work. atelier does not watch for conflicts between layers. mcp__atelier__status lists the stack and says which layer\'s base has moved.' +
              (config.maxRuns === 1
                ? ' One run is under way at a time (max_runs: 1).'
                : ' Several runs may be under way at once, one per layer, up to ' + config.maxRuns + ' (max_runs): start another while one goes on when the person asks for it. A layer whose run is under way takes no second one, and a run outside git, in this folder, goes alone. Each run\'s questions and last message name the run and its layer; mcp__atelier__answer takes a question\'s id, whatever its run.'),
          ]),
      ...(asking.length === 0
        ? []
        : [
            '',
            'Questions. A message from the atelier may carry a question: ' + asking.join('; ') + '. Answer it yourself only where the spec or the person already settled it; otherwise ask the person. Then call mcp__atelier__answer with the question\'s id and the answer.',
          ]),
      '',
      order.length === 0
        ? 'End. This workflow ends at design: no stage follows it for a run to go through, so you hand nothing over and mcp__atelier__start is refused. The spec, settled with the person, is its result: tell them when it is.'
        : 'End. When the run is done, or stops, one message reaches you: each stage\'s report in short, what was sent back and how many times, what is still to fix' +
          (order.some(stage => stage.decisions !== null) ? ' and what was kept for the person\'s decision' : '') +
          ', stage by stage. Go through it with the person: what to fix, what to leave. For what is to be fixed, amend the spec and start a new run' +
          (takers.length > 0 ? ' with the tasks concerned.' : '.'),
    ].join('\n') + added(config.leadPrompt)
  )
}

/** One run in a line: where it is, its layer, its tasks, its questions. */
const runLine = (run: Run): string => {
  const green = run.tasks.filter(task => task.verdict === 'green').length
  const open = run.questions.filter(question => question.answer === null)

  return (
    'run ' + run.id + ' is ' + (run.phase === 'running' ? 'at ' : '') + whereOf(run) + (run.layer === '' ? '' : ', in layer ' + run.layer + ' (' + run.branch + ')') +
    (run.tasks.length === 0 ? '' : ', ' + green + ' of ' + run.tasks.length + ' tasks green') +
    (open.length === 0 ? '' : ', ' + open.length + ' question' + (open.length === 1 ? '' : 's') + ' waiting for mcp__atelier__answer (' + open.map(question => question.id).join(', ') + ')')
  )
}

/**
 * The line each of the person's messages carries while atelier is on; what
 * it says of the runs follows the stages in force: each run under way in a
 * line, or the last one when none is.
 */
export const leadReminder = (runs: readonly Run[], focus: Focus | null, config: Config): string => {
  const order = runStagesOf(config)
  const going = runs.filter(run => run.phase === 'running')
  const only = going.length === 1 ? going[0] : undefined
  const last = runs.at(-1)

  return (
    (order.length === 0
      ? 'atelier is on: you are the design lead, and this workflow ends at design: the spec settled with the person is its result. '
      : isWrittenIn(config, order)
        ? 'atelier is on: you are the design lead, and code and tests go through mcp__atelier__start, never through you or another agent. '
        : 'atelier is on: you are the design lead, and once the person agrees to a spec, mcp__atelier__start takes it through ' + order.map(stage => stage.name).join(', ') + '. ') +
    (focus === null
      ? 'No subject is set: call mcp__atelier__focus once you know what this session is about. '
      : 'Subject shown to the person: ' + (focus.ref === '' ? '' : focus.ref + ' ') + focus.title + ' (mcp__atelier__focus when it changes). ') +
    (going.length > 1
      ? going.length + ' runs under way (max_runs: ' + config.maxRuns + '):\n' + going.map(run => '- ' + runLine(run)).join('\n')
      : only !== undefined
        ? 'Now ' + runLine(only) + '.'
        : last === undefined
          ? 'No run yet.'
          : 'Now ' + runLine(last) + '.')
  )
}

/**
 * The instructions of a stage's orchestrator: its teams, where its stage
 * stands in the run, its tools, and how it works, written from what its
 * stage declares and from the stages that may send back to it.
 */
export const orchestratorPrompt = (config: Config, stage: StageDef): string => {
  const teams = teamsAt(config, stage.name)
  const writing = teams.filter(writes)
  const reading = teams.filter(team => !writes(team))
  const order = runStagesOf(config)
  const senders = order.filter(item => item.sendsBack?.to === stage.name)
  const about = aboutOf(stage, config.stages)
  const sorting = sortingOf(stage)
  const method: string[] = []
  const step = (line: string): void => {
    method.push(method.length + 1 + '. ' + line)
  }

  step(
    writing.length > 0
      ? 'Dispatch ' + (reading.length === 0 ? 'all the teams' : 'the teams that write (' + listed(writing.map(team => team.name)) + ')') + ' on every task, in one call.' +
          (reading.length === 0 ? '' : ' Once they have reported, dispatch ' + listed(reading.map(team => team.name)) + ' with a note on what to read.')
      : 'Dispatch your teams, each with a note on what to do, from the spec and from what the stages before yours reported.',
  )
  step('Read the reports. A report that says the contract is ambiguous or cannot be followed is a question: escalate it before going on.')
  step('Where a report shows a team left its part undone or departed from the spec, send it feedback and read its new report. You may read any file to decide.')
  step(
    'End with a short report once the work of your stage is done: ' + (writing.length > 0 ? 'what was done, task by task, and what is left open' : 'what your teams found, and what is left open') +
      '. It is your stage\'s report: the stages after yours are given it, and the design lead reads it in the run\'s last message.' + (sorting === '' ? '' : ' Sort it as follows.'),
  )

  if (senders.length > 0) {
    step(
      'The atelier may wake you later with what ' + listed(senders.map(item => item.name)) + ' sent back to your stage: ' +
        senders.map(item => (item.mode === 'command' ? 'the end of the output of ' + item.name : 'what ' + item.name + ' asks to fix')).join(', or ') +
        '. Find for each point the task and the team it belongs to; you may read any file to decide. ' +
        (writing.length > 0 ? 'Mark each task at fault red with a one-line note, then send ' : 'Send ') +
        'each team its part, all in one feedback call, read the new reports, and end again with a short report: what was fixed, and what was left, with why.',
    )
  }

  return (
    [
      'You are the orchestrator of the ' + stage.name + ' stage of a software factory run' + (about === '' ? '.' : ': ' + sentence(about)) + ' You write no code and no tests, and you do not talk to the person.' +
        (writing.length > 0 ? ' Teams work from one spec, each on its own files, and cannot talk to each other; you are their only link.' : '') + ' The teams of your stage:',
      teams.map(teamLine).join('\n'),
      '',
      'The run goes through its stages in this order: ' + order.map(item => item.name + (item.name === stage.name ? ' (yours)' : '')).join(', ') +
        '. The atelier moves it from one stage to the next: you start no other stage, and you run no tests.',
      '',
      'You act through your tools alone:',
      '- mcp__atelier__dispatch starts agents of one team of your stage, or of all, and returns each agent\'s report once all have finished. A team that writes works on tasks, shared out among its agents; one that reads is given your note. The call lasts as long as the agents work, minutes at least: wait on it. Called again meanwhile for the same tasks, it starts nobody and waits on the agents already at work. You may say how many agents a team gets, within its bounds: more for many or heavy tasks, fewer for a small change. notes gives a team what its agents are told beside the spec.',
      '- mcp__atelier__feedback wakes the agents that hold a task, or the agents of a team that reads, with your message and returns their new reports, as long a call as a dispatch.',
      ...(writing.length > 0 ? ['- mcp__atelier__mark records a task as green, red or blocked, with a note, on the board the person follows.'] : []),
      '- mcp__atelier__escalate sends a question up to the design lead, who may ask the person, and returns the answer.',
      '',
      'Method.',
      ...method,
      ...(sorting === '' ? [] : ['', sorting]),
      '',
      'Rules.',
      '- The spec is the referee, not the code and not the tests.',
      ...(writing.length > 0
        ? ['- Keep the teams apart. To those who write the code, describe a failure by what is observable: the behaviour the spec states, the input, what came out. Never paste test code. To those who write the tests, say what the spec states and where their test departs from it. Never paste implementation code.']
        : []),
      '- Do not settle a real ambiguity yourself: escalate. A question costs the person a minute, a wrong guess costs a round.',
      '- If a tool tells you the run was stopped, end at once with a short report.',
    ].join('\n') + added(stage.orchestrator?.prompt ?? '')
  )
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
    'Write only what your tasks ask for. Do not run the test suite: that is not your part of the run. You may build or type-check what you wrote. If the contract is ambiguous, contradicts itself or cannot be followed in this codebase, do not guess silently: take the reading closest to the spec and say so in your report.',
    '',
    'End with a report: for each task, the files you wrote or changed, and anything in the contract you could not follow or had to interpret. You may be woken later with what failed; fix that, and report again.',
  ].join('\n'),
  testers: [
    'You are a tester in a software factory run. You write the tests for the tasks you are given, from the spec and its interface contract, and you write no implementation: another team, which you cannot talk to, writes it from the same contract at the same time. The code may be missing or half-written when you look, so the contract is your reference, not what you find there, and the tests are expected to fail until the code is done.',
    '',
    'Test the behaviour the spec states, through the paths, names and signatures the contract gives: the normal cases, the edge cases and the errors it names. Do not test what the spec does not say. Follow the project\'s test framework and layout. Do not run the suite to make it pass, and write no stub of the code under test. If the contract is ambiguous or cannot be tested as written, do not guess silently: take the reading closest to the spec and say so in your report.',
    '',
    'End with a report: for each task, the test files you wrote and what each covers, and anything in the contract you had to interpret. You may be woken later with a test that departs from the spec; fix that, and report again.',
  ].join('\n'),
}

/** The reviewers' instructions: the result where something was built before their stage, the spec where nothing was. */
const reviewersPrompt = (isBuilt: boolean, isTested: boolean): string =>
  isBuilt
    ? [
        'You are a reviewer in a software factory run: the code and its tests were written by separate teams from one spec' + (isTested ? ', and the tests pass' : '') + '. You read the result from one angle and you change no file.',
        '',
        'Read the spec, then the code and tests of the tasks (git status and git diff show what the run changed), and report what you find from your angle.',
      ].join('\n')
    : [
        'You are a reviewer in a software factory run. Nothing is built when you read: you read the spec, and the project as it stands, from one angle, and you change no file.',
        '',
        'Read the spec, then the code it touches, and report what you find from your angle.',
      ].join('\n')

/**
 * A team's system prompt: the mod's own for a built-in team, the project's
 * inside a frame otherwise. The frame follows whether the team writes (it
 * works under its paths) or reads (it reads and reports), and what it reads
 * follows its place in the run. At a stage with no orchestrator, its agents
 * sort what they find under the headings the stage declares.
 */
export const teamPrompt = (team: Team, config: Config): string => {
  const stage = config.stages.find(item => item.name === team.stage)
  const { isBuilt, isTested } = placeOf(config, team.stage)
  // At a stage with an orchestrator, the orchestrator sorts the stage's report.
  const sorting = stage?.mode === 'parallel' ? sortingOf(stage) : ''
  const builtin = team.base === 'reviewers' ? reviewersPrompt(isBuilt, isTested) : BUILTIN[team.base]

  if (builtin !== undefined) {
    return builtin + (sorting === '' ? '' : '\n\n' + sorting) + added(team.prompt)
  }

  const at = team.stage === 'build' || team.stage === 'review' ? '' : ', at its ' + team.stage + ' stage'
  const isTasked = stage?.mode === 'orchestrated'
  const [opening, closing] =
    stage?.mode === 'lead' && !writes(team)
      ? [
          'You are one of the ' + team.name + ', a team the design lead of a software factory calls in on a spec before anything is built. ' + team.description,
          'You change no file. End with a report of what you found, most serious first; say so plainly when you find nothing of substance.',
        ]
      : writes(team)
        ? [
            'You are one of the ' + team.name + ', a team of a software factory run' + at + '. ' + team.description + ' Other teams work ' + (isTasked ? 'on the same tasks ' : '') +
              'from the same spec, each on its own files; you cannot talk to them, and you write only the files that are yours. Do your team\'s part of ' + (isTasked ? 'each task you are given' : 'what you are given') + ', and nothing else.',
            'If the contract is ambiguous or cannot be followed, do not guess silently: take the reading closest to the spec and say so in your report. End with a report: ' +
              (isTasked ? 'for each task, ' : '') + 'the files you wrote or changed, and anything you had to interpret. You may be woken later with what to fix; fix that, and report again.',
          ]
        : [
            'You are one of the ' + team.name + ', a team that reads ' +
              (isBuilt ? 'the result of a software factory run' + (isTested ? ' once its tests pass' : '') : 'the spec of a software factory run before anything is built') + at + '. ' + team.description,
            (isBuilt ? 'You change no file (git status and git diff show what the run changed).' : 'You change no file: read the spec, and the project as it stands.') +
              (sorting === '' ? ' End with a report of what you found, most serious first; say so plainly when you find nothing of substance.' : ''),
          ]

  return [opening, '', team.prompt, '', closing + (sorting === '' ? '' : '\n\n' + sorting)].join('\n')
}

/** A prompt around the person's part of it: the text before the part, the text after, and the prompt when the part is empty. */
export type Around = { before: string; after: string; without: string }

/** Where the person's part goes while a prompt is composed to be cut there: no prompt holds it otherwise. */
const PART = '\x00atelier:part\x00'

const around = (compose: (part: string) => string): Around => {
  const whole = compose(PART)
  const at = whole.indexOf(PART)

  return {
    before: at < 0 ? whole : whole.slice(0, at),
    after: at < 0 ? '' : whole.slice(at + PART.length),
    without: compose(''),
  }
}

/**
 * What atelier writes around the person's part of each prompt a config
 * composes: the design lead's brief (lead.prompt), the instructions of each
 * stage's orchestrator (its prompt), each team's system prompt (its prompt),
 * by stage and by team name. Each is composed with a mark in the place of the
 * part and cut there, so that before, the part and after are the prompt
 * itself whenever the part is not empty; without is the prompt when it is,
 * which leaves out what only introduces the part.
 */
export const promptsAround = (config: Config): { lead: Around; stages: Record<string, Around>; teams: Record<string, Around> } => ({
  lead: around(part => leadBrief({ ...config, leadPrompt: part })),
  stages: Object.fromEntries(
    config.stages.flatMap(stage => {
      const own = stage.orchestrator

      return stage.mode === 'orchestrated' && own !== null ? [[stage.name, around(part => orchestratorPrompt(config, { ...stage, orchestrator: { ...own, prompt: part } }))]] : []
    }),
  ),
  teams: Object.fromEntries(config.teams.map(team => [team.name, around(part => teamPrompt({ ...team, prompt: part }, config))])),
})

/** A task as one team reads it (its own files), or as an orchestrator and readers do (every team's). */
const taskBlock = (task: Task, team: string | null): string =>
  [
    '## ' + task.id + ': ' + task.title,
    ...Object.entries(task.paths)
      .filter(([name, paths]) => (team === null || name === team) && paths.length > 0)
      .map(([name, paths]) => (team === null ? name + ': ' : 'Your files: ') + paths.join(', ')),
    '',
    task.contract,
  ].join('\n')

/**
 * The spec as an agent of a run is given it: its text, and the path it is
 * named by. The file is in the session's folder: an agent that works in a
 * worktree is given its absolute path, as it is not in that worktree.
 */
export type Spec = { text: string; path: string }

const specBlock = (spec: Spec): string =>
  'The spec (' + spec.path + '):\n\n' + cut(spec.text, SPEC_LIMIT)

/**
 * Where an agent of a run works when the run has a worktree of its own: the
 * folder and its branch, and what it leaves to atelier. Empty for a run in
 * the session's folder.
 */
export const whereLines = (run: Run): string[] =>
  run.cwd === ''
    ? []
    : [
        '',
        'You work in ' + run.cwd + ', a git worktree on the branch ' + run.branch + ': every path of the tasks is relative to that folder, and you write nothing outside it. Do not commit, switch branch, push or rebase: atelier commits the run\'s work once the run ends.',
      ]

/** The first turn of an agent of a team that writes, dispatched on tasks: its tasks, then the spec whole. */
export const workerBrief = (run: Run, spec: Spec, team: Team, label: string, tasks: readonly Task[]): string =>
  [
    'Run ' + run.id + '. You are ' + label + '.',
    ...whereLines(run),
    '',
    'Your tasks:',
    '',
    tasks.map(task => taskBlock(task, team.name)).join('\n\n'),
    '',
    '---',
    '',
    specBlock(spec),
  ].join('\n')

const verdictOf = (pass: Pass): string =>
  pass.verdict === 'pass' ? 'passed' : pass.verdict === 'fail' ? 'failed' : pass.verdict === 'stop' ? 'stopped the run' : 'cut short'

/**
 * What a stage is given beside the spec: what was sent back to it, what it
 * asked to fix itself the last time it worked, and the last report of each
 * stage before it in the run.
 */
export const inputOf = (run: Run, pass: Pass): string => {
  const at = run.stages.findIndex(stage => stage.name === pass.stage)
  const before = run.stages.slice(0, Math.max(0, at)).flatMap(stage => {
    const last = run.passes.findLast(item => item.stage === stage.name && item.id < pass.id && item.verdict !== null)

    return last === undefined
      ? []
      : ['### ' + stage.name + ' (' + verdictOf(last) + ')\n\n' + (cutEnd(last.report.trim(), PART_LIMIT) || '(no report)') + (last.answer === '' ? '' : '\n\nThe person decided: ' + last.answer)]
  })
  const own = run.passes.findLast(item => item.stage === pass.stage && item.id < pass.id && item.verdict === 'fail' && item.fix !== '')
  const back = run.returning.findLast(item => item.from === pass.from && item.to === pass.stage)

  return [
    ...(pass.from === ''
      ? []
      : ['## Sent back by ' + pass.from + (back === undefined ? '' : ', round ' + back.round + ' of ' + back.rounds), '', cutEnd(pass.sent.trim(), PART_LIMIT) || '(nothing more)', '']),
    ...(own === undefined ? [] : ['## What this stage asked to fix the last time it worked', '', cutEnd(own.fix, PART_LIMIT), '', 'Check what became of it.', '']),
    ...(before.length === 0 ? [] : ['## What the stages before this one reported', '', before.join('\n\n')]),
  ]
    .join('\n')
    .trim()
}

/** The first turn of a stage's orchestrator: its tasks, the stage's input, then the spec whole. */
export const orchestratorBrief = (run: Run, stage: StageDef, spec: Spec, input: string, config: Config): string => {
  const mine = teamsAt(config, stage.name).filter(writes).map(team => team.name)
  const tasks = run.tasks.filter(task => Object.keys(task.sides).some(name => mine.includes(name)))

  return [
    'Run ' + run.id + ', stage ' + stage.name + (tasks.length === 0 ? '.' : ', ' + plural(tasks.length, 'task') + '.'),
    ...whereLines(run),
    ...(tasks.length === 0
      ? []
      : ['', 'The tasks:', '', tasks.map(task => taskBlock(task, null) + '\nTeams: ' + Object.keys(task.sides).filter(name => mine.includes(name)).join(', ')).join('\n\n')]),
    ...(input === '' ? [] : ['', input]),
    '',
    '---',
    '',
    specBlock(spec),
  ].join('\n')
}

/** What wakes a stage's orchestrator when a later stage sent back to it. */
export const backMessage = (run: Run, pass: Pass): string => {
  const back = run.returning.findLast(item => item.from === pass.from && item.to === pass.stage)

  return [
    'The run came back to your stage: ' + pass.from + ' sent this back' + (back === undefined ? '' : ', round ' + back.round + ' of ' + back.rounds) + '.',
    '',
    cutEnd(pass.sent.trim(), PART_LIMIT) || '(it sent nothing more)',
    '',
    'Find the task and the team each point belongs to, have it fixed with mcp__atelier__feedback, then end with a short report: what was fixed, and what was left, with why.',
  ].join('\n')
}

/**
 * The first turn of an agent at a stage with no orchestrator, or of a team
 * that reads, dispatched by its orchestrator with a note: the stage, its
 * angle, what it is given, then the spec whole.
 */
export const stageBrief = (run: Run, spec: Spec, stage: StageDef, angle: Angle | null, input: string, note = ''): string => {
  const about = aboutOf(stage, run.stages)

  return [
    'Run ' + run.id + '. You work at its ' + stage.name + ' stage' + (about === '' ? '.' : ': ' + sentence(about)) +
      (angle === null ? '' : ' Your angle: ' + angle.name + (angle.focus === '' ? '' : '. ' + angle.focus)),
    ...whereLines(run),
    ...(note === '' ? [] : ['', 'From the orchestrator of the stage:', '', note]),
    ...(run.tasks.length === 0 ? [] : ['', 'The tasks of the run:', '', run.tasks.map(task => taskBlock(task, null)).join('\n\n')]),
    ...(input === '' ? [] : ['', input]),
    '',
    '---',
    '',
    specBlock(spec),
  ].join('\n')
}

/** What a stage still asks to fix once the run is over: what its last pass sent back, or would have, and was left. */
const leftOf = (run: Run, stage: StageDef): string => {
  const last = run.passes.findLast(pass => pass.stage === stage.name)

  return last?.verdict === 'fail' ? last.fix : ''
}

/** What a stage kept for the person's decision, each time it worked, with what they decided where the run asked. */
const keptOf = (run: Run, stage: StageDef): string => {
  const kept = run.passes.filter(pass => pass.stage === stage.name && (pass.decide !== '' || pass.answer !== ''))

  return kept
    .map((pass, index) =>
      [
        kept.length === 1 ? '' : '#### Pass ' + (index + 1) + '\n\n',
        cutEnd(pass.decide, PART_LIMIT),
        pass.answer === '' ? '' : '\n\nThe person decided: ' + pass.answer,
      ].join(''),
    )
    .join('\n\n')
}

/** One stage in the run's last message. */
const stageSection = (run: Run, stage: StageDef): string => {
  const passes = run.passes.filter(pass => pass.stage === stage.name)
  const last = passes.at(-1)
  const about = aboutOf(stage, run.stages)
  const sent = run.returns[stage.name] ?? 0
  const allowed = (stage.sendsBack?.rounds ?? 0) + (run.granted[stage.name] ?? 0)
  const left = leftOf(run, stage)
  const kept = keptOf(run, stage)
  const how =
    last?.verdict === 'pass' ? 'Passed' : last?.verdict === 'fail' ? 'Failed' : last?.verdict === 'stop' ? 'Stopped the run' : 'Still at work when the run stopped'

  return [
    '## ' + stage.name + (about === '' ? '' : ': ' + about),
    how + (passes.length > 1 ? ' (it worked ' + passes.length + ' times)' : '') + (last === undefined || last.outcome === '' || last.verdict === 'pass' ? '' : ': ' + last.outcome) + '.' +
      (sent === 0 ? '' : ' It sent back to ' + (stage.sendsBack?.to ?? 'an earlier stage') + ' ' + plural(sent, 'time') + ', of the ' + allowed + ' it may.'),
    '### Report\n\n' + (cutEnd(last?.report.trim() ?? '', PART_LIMIT) || '(none)'),
    ...(left === '' ? [] : ['### Still to fix\n\n' + cutEnd(left, PART_LIMIT)]),
    ...(kept === '' ? [] : ['### Kept for a decision\n\n' + kept]),
  ].join('\n\n')
}

/**
 * The one message that ends a run, for the design lead: how it ended, then
 * stage by stage its report in short, what it sent back and how many times,
 * what is still to fix and what was kept for the person's decision.
 */
export const endMessage = (run: Run, why: string, path: string, layer = ''): string => {
  const worked = run.stages.filter(stage => run.passes.some(pass => pass.stage === stage.name))
  const green = run.tasks.filter(task => task.verdict === 'green').length
  const left = worked.filter(stage => leftOf(run, stage) !== '').map(stage => stage.name)
  const kept = worked.filter(stage => keptOf(run, stage) !== '').map(stage => stage.name)

  return [
    // Its layer is named with it: several runs may be under way, one per layer.
    'Run ' + run.id + (run.layer === '' ? '' : ', in layer ' + run.layer + ',') +
      (run.phase === 'done' ? ' is done: it went through ' + worked.map(stage => stage.name).join(', ') + '.' : ' stopped at ' + run.stage + ': ' + why + '.') +
      (run.tasks.length === 0 ? '' : ' ' + green + ' of ' + plural(run.tasks.length, 'task') + ' green.') +
      ' What each stage reported follows, stage by stage' +
      (left.length === 0 ? '' : ', with what is still to fix (' + listed(left) + ')') +
      (kept.length === 0 ? '' : ', and what was kept for the person\'s decision (' + listed(kept) + ')') +
      ' (also in ' + path + '). Go through it with the person: what to fix, what to leave. For what is to be fixed, amend the spec and start a new run' +
      (run.tasks.length === 0 ? '.' : ' with the tasks concerned.'),
    ...(layer === '' ? [] : [layer]),
    ...worked.map(stage => stageSection(run, stage)),
  ].join('\n\n')
}

/** What came of the commit at the end of a run that is done: the commit made and its title, nothing to commit, or git's output when it failed. */
export type Committed = { made: string; title: string } | { none: true } | { failed: string }

/**
 * The run's layer in its last message: its branch and folder, what it is
 * stacked on, the commit made at the end or why there is none, and what is
 * left to the person. committed is null for a run that stopped, which
 * commits nothing.
 */
export const layerText = (layer: Layer, committed: Committed | null): string =>
  [
    'Layer ' + layer.name + ': the branch ' + layer.branch + ', in ' + layer.path + ', stacked on ' + belowOf(layer) + '. ' +
      (committed === null
        ? 'The run stopped, so atelier committed nothing: its work is left uncommitted in the worktree. '
        : 'made' in committed
          ? 'atelier committed the run\'s work there as ' + committed.made.slice(0, 7) + ' (' + committed.title + '). '
          : 'none' in committed
            ? 'There was nothing to commit: the run left no change in the worktree. '
            : 'The commit failed, so the work is left uncommitted in the worktree, where nothing is lost; what git said is below. ') +
      'Push the branch or open a pull request only when the person asks. To fix this layer, start a run with layer set to ' + layer.name + '.',
    ...(committed !== null && 'failed' in committed ? [cutEnd(committed.failed.trim(), PART_LIMIT) || '(no output)'] : []),
  ].join('\n\n')
