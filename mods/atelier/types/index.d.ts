/** What an orchestrator and every team set; an empty model is the session's subagent default. */
export type Solo = {
  model: string
  effort: string
  /** Added to its own instructions; for a team of the project's, its instructions whole. */
  prompt: string
  /** How its permission asks are decided; empty: as the session's. */
  permissionMode: string
  /** Skills loaded into each of its agents before its first turn, named as /skills lists them. */
  skills: string[]
}

/**
 * Who works inside a stage: the design lead (the person's own session), an
 * orchestrator that splits the work among the stage's teams, every team that
 * is on at once with the same input, or a shell command and no agent.
 */
export type StageMode = 'lead' | 'orchestrated' | 'parallel' | 'command'

/** Where a stage sends what fails, how many times in a run, and what follows once they are used. */
export type SendsBack = { to: string; rounds: number; then: 'continue' | 'stop' | 'ask' }

/** One stage of the pipeline a config sets, in the order a run goes through them. */
export type StageDef = {
  /** design, build, tests, review, or a stage of the project's own. */
  name: string
  /** One of the four the mod ships. */
  isBuiltin: boolean
  description: string
  mode: StageMode
  /** orchestrated: its model, effort, prompt and skills as resolved over the config's orchestrator; null otherwise. */
  orchestrator: Solo | null
  /** command: the command; empty for the built-in tests left to the project's test commands, and for every other mode. */
  run: string
  /** null: the stage sends nothing back, and only hands over. */
  sendsBack: SendsBack | null
  /** end: what takes the person's decision is kept for the run's last message; now: the run waits for it; null: nothing is kept apart. */
  decisions: 'end' | 'now' | null
}

/** The name of a stage of the pipeline. */
export type Stage = string

/** Where a run stands: under way (Run.stage names the stage it is at), over, or stopped before its end. */
export type Phase = 'running' | 'done' | 'stopped'

/** One team's progress on a task. */
export type Side = 'pending' | 'working' | 'reported' | 'failed'

/** What the tests last said of a task; blocked waits on the person. */
export type Verdict = 'untested' | 'red' | 'green' | 'blocked'

/** One unit of the spec's interface contract, and one card of the board. */
export type Task = {
  id: string
  title: string
  /** The names, signatures and behaviour every team works from. */
  contract: string
  /** The files of the task each team that takes tasks owns, by team name. */
  paths: Record<string, string[]>
  /** The progress of each team that takes part in the task, by team name. */
  sides: Record<string, Side>
  verdict: Verdict
  /** How many times an orchestrator sent feedback on this task: a count, which nothing caps. */
  rounds: number
  note: string
}

/** One agent of a run, or of the design stage. */
export type Worker = {
  /** The agent's id, as the engine lists it; empty for one that did not start. */
  id: string
  /** Its team's name in the project's YAML; orchestrator for the orchestrator of a stage. */
  team: string
  /** The name of the stage it works at. */
  stage: Stage
  /** Its name on the board: implementers-1, reviewers:spec, build orchestrator. */
  label: string
  taskIds: string[]
  status: 'running' | 'done' | 'failed' | 'stopped'
  startedAt: number
  endedAt: number | null
  /** How many times it ran: once, plus one per message it was woken with. */
  runs: number
  /** The pass of the run it works in, which it was last woken for; 0 for an agent of the design stage. */
  pass: number
  /** Its last report, cut, at a stage with no orchestrator: its team's part of the stage's report. Empty elsewhere. */
  report: string
}

/**
 * A question for the design lead; answer is null until it answers. about
 * says who waits on it: an orchestrator that escalated (its tool call), or
 * the engine, for a stage whose returns are used (then: ask; the answer
 * starts with retry, continue or stop) or that keeps what takes a decision
 * now (decisions). Absent from a question an earlier version stored: an
 * escalation.
 */
export type Question = {
  id: string
  text: string
  askedAt: number
  answer: string | null
  about?: 'escalate' | 'then' | 'decisions'
  /** The pass it is about. */
  pass?: number
}

/** detail names the file of the run's messages/ folder that holds what was said then: what an agent was given, or what it reported. */
export type LogEntry = { at: number; text: string; detail?: string }

/** The last test command run; exitCode is null when it did not finish. */
export type TestRun = {
  at: number
  command: string
  exitCode: number | null
}

/**
 * One time a stage works in a run: once as the run goes through it, and
 * again each time a return brings the run back to it or through it.
 */
export type Pass = {
  /** Its number in the run, from 1: the agents and the questions of the pass name it. */
  id: number
  stage: Stage
  /**
   * starting: entered, nothing started yet; working: its agents, its
   * orchestrator or its command at work; closed: its verdict is in, for the
   * engine to act on; asking: it waits on the design lead's answer; over:
   * the engine has moved on.
   */
  state: 'starting' | 'working' | 'closed' | 'asking' | 'over'
  /** stop: it cannot go on (its orchestrator ended without a report, none of its agents reported); null while it works, or when the run stopped first. */
  verdict: 'pass' | 'fail' | 'stop' | null
  /** When it was entered, then when its work started: a command's result is the pass's only while this still holds. */
  startedAt: number
  endedAt: number | null
  /** The stage whose return brought the run back here, and what it sent; empty when none did. */
  from: Stage
  sent: string
  /** The stage's report, cut. */
  report: string
  /** What it asks to fix, at a stage that sends back; what takes the person's decision, at one that keeps it. */
  fix: string
  decide: string
  /** decisions now: what the design lead answered, which goes on with the report. */
  answer: string
  /** What came of it, in a few words: why it stopped the run, where it sent back to. */
  outcome: string
}

/** A return under way: from sent back to to, the round-th time of the rounds it has. */
export type Return = { from: Stage; to: Stage; round: number; rounds: number }

/**
 * One layer of the session's stack: a branch and the git worktree it is
 * checked out in, stacked on the layer below it. One run makes a layer; a
 * later run may work in it again.
 */
export type Layer = {
  /** Its name in the stack: the slug of the spec that made it, made unique (-2, -3...). */
  name: string
  branch: string
  /** The worktree, absolute. */
  path: string
  /** The layer below it; empty at the bottom of the stack, where it starts from the session's HEAD. */
  on: string
  /** The ref it was created from: the branch of the layer below, or the session's branch, or its commit when detached. */
  base: string
  /** The commit it started at. */
  baseCommit: string
  /** The spec of the run that made it, as the session's folder names it. */
  specPath: string
  /** The ids of the runs that worked in it, in order. */
  runs: string[]
  /** The last commit a run made in it; empty while none has. */
  commit: string
  createdAt: number
}

export type Run = {
  id: string
  specPath: string
  startedAt: number
  phase: Phase
  /** The stage the run is at, or was at when it ended. */
  stage: Stage
  /** The pipeline the run goes through: the config's stages as it started. */
  stages: StageDef[]
  /** Each time a stage worked, in order; the last is the one under way. */
  passes: Pass[]
  /** How many times each stage has sent back, by its name. */
  returns: Record<string, number>
  /** The rounds the design lead added to a stage's own by answering retry, by its name. */
  granted: Record<string, number>
  /** The returns under way, the latest last: one ends once its sender passes, or gives up. */
  returning: Return[]
  /** None in a run where no stage has an orchestrator and teams that write. */
  tasks: Task[]
  workers: Worker[]
  questions: Question[]
  log: LogEntry[]
  tests: TestRun | null
  /**
   * The git tree of the working tree as the run started, which its changes
   * are read against; null outside a git repository.
   */
  base: string | null
  /**
   * The layer of the stack the run works in; empty when it works in the
   * session's folder (worktrees off, no git repository). A run an earlier
   * version stored has none of these three, and reads as empty.
   */
  layer: string
  /** The folder the run works in, absolute: its layer's worktree; empty for the session's folder. */
  cwd: string
  /** The branch of its layer; empty when it has none. */
  branch: string
}

/** What the session is working on, as the band shows it: a name, and a ticket or branch. */
export type Focus = { title: string; ref: string }

declare module 'claude-code' {
  /** The mod's own tools, as the model calls them; their inputs are read loosely. */
  interface McpToolInputs {
    mcp__atelier__focus: Record<string, unknown>
    mcp__atelier__start: Record<string, unknown>
    mcp__atelier__status: Record<string, unknown>
    mcp__atelier__answer: Record<string, unknown>
    mcp__atelier__dispatch: Record<string, unknown>
    mcp__atelier__mark: Record<string, unknown>
    mcp__atelier__feedback: Record<string, unknown>
    mcp__atelier__escalate: Record<string, unknown>
  }

  interface PluginState {
    atelier: {
      /** Whether the main loop is the design lead in this session. */
      enabled: boolean
      /** Whether the lead has its full brief in the conversation as it stands. */
      briefed: boolean
      focus: Focus | null
      /**
       * The runs under way, then the ended ones kept for the board and the
       * status (the last 8), in the order they started. A run under way is
       * never dropped.
       */
      runs: Run[]
      /**
       * The one run 0.2.0 and the first 0.3.0 stored. Read once as the mod
       * loads, moved into runs, then set to null.
       */
      run: Run | null
      /** How many questions the session's runs have asked: the next one's id is q<asked + 1>, unique across runs. */
      asked: number
      /** The agents of the design stage the lead dispatched since the last run started. */
      design: Worker[]
      /** The session's stack of layers, the bottom first: each a branch and its worktree. */
      stack: Layer[]
    }
  }
}
