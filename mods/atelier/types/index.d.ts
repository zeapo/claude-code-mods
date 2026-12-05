/** When a team works: on the design, in a run's build, or on its result. */
export type Stage = 'design' | 'build' | 'review'

/** Where a run stands: its teams building, its reviewers reading, or over. */
export type Phase = 'build' | 'review' | 'done' | 'stopped'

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
  /** The files of the task each build team owns, by team name. */
  paths: Record<string, string[]>
  /** The progress of each build team that takes part in the task, by team name. */
  sides: Record<string, Side>
  verdict: Verdict
  /** Rounds of feedback sent on this task. */
  rounds: number
  note: string
}

/** One agent of a run, or of the design stage. */
export type Worker = {
  /** The agent's id, as the engine lists it. */
  id: string
  /** Its team's name in the project's YAML; the orchestrator is its own. */
  team: string
  stage: Stage | 'orchestrator'
  /** Its name on the board: implementers-1, reviewers:spec. */
  label: string
  taskIds: string[]
  status: 'running' | 'done' | 'failed' | 'stopped'
  startedAt: number
  endedAt: number | null
  /** How many times it ran: once, plus one per feedback it was woken with. */
  runs: number
}

/** A question the orchestrator sent up; answer is null until the lead answers. */
export type Question = {
  id: string
  text: string
  askedAt: number
  answer: string | null
}

/** detail names the file of the run's messages/ folder that holds what was said then: what an agent was given, or what it reported. */
export type LogEntry = { at: number; text: string; detail?: string }

/** The last test command run; exitCode is null when it did not finish. */
export type TestRun = {
  at: number
  command: string
  exitCode: number | null
  taskId: string | null
}

/** One reviewer's report, under its agent's label. */
export type Review = { label: string; status: string; text: string }

export type Run = {
  id: string
  specPath: string
  startedAt: number
  phase: Phase
  maxRounds: number
  tasks: Task[]
  workers: Worker[]
  questions: Question[]
  log: LogEntry[]
  tests: TestRun | null
  reviews: Review[]
  /**
   * The git tree of the working tree as the run started, which its changes
   * are read against; null outside a git repository. Absent from a run an
   * earlier version stored: read it as null.
   */
  base: string | null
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
    mcp__atelier__run_tests: Record<string, unknown>
    mcp__atelier__mark: Record<string, unknown>
    mcp__atelier__feedback: Record<string, unknown>
    mcp__atelier__escalate: Record<string, unknown>
    mcp__atelier__review: Record<string, unknown>
  }

  interface PluginState {
    atelier: {
      /** Whether the main loop is the design lead in this session. */
      enabled: boolean
      /** Whether the lead has its full brief in the conversation as it stands. */
      briefed: boolean
      focus: Focus | null
      run: Run | null
      /** The agents of the design stage the lead dispatched since the last run started. */
      design: Worker[]
    }
  }
}
