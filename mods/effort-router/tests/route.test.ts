import { expect, test } from 'claude-code/testing'

import type { TurnStepInput, TurnStepResult } from 'claude-code'
import type { Plugin } from 'claude-code/testing'

const STEP: TurnStepInput = {
  turnId: 't1',
  index: 0,
  model: 'claude-fable-5-2',
  effort: 'high',
  messageCount: 1,
}

// The fields the mod reads of a step's answer; the engine's has more.
const ANSWER = {
  turnId: 't1',
  index: 0,
  answer: '',
  toolUses: [],
} as unknown as TurnStepResult

// A test states only what the person types: the engine stamps the rest.
const route = (args?: string) => ({ command: 'route', args }) as never

// The engine stamps the origin of a prompt; a test states the person's Enter.
const typed = (text: string) =>
  ({ text, origin: { kind: 'composer' }, wait: false }) as never

// The band above the prompt, as the engine asks the mod to draw its row.
const BAND = {
  plugin: 'effort-router',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

// The surfaces the engine raises `AbovePrompt` on.
const BAND_SURFACES = ['terminal', 'desktop', 'mobile'] as const

// The parts of a mounted drawing these tests read.
type Found = { text: string; props: Record<string, unknown> }
type Drawing = {
  drawn: () => Promise<{ type: string; children?: unknown[] }>
  find: (query: { type: string; text?: RegExp }) => Promise<Found | undefined>
  findAll: (query: { type: string; text?: RegExp }) => Promise<Found[]>
}

// A drawn element's text: its strings in document order.
const textOf = (node: unknown): string =>
  typeof node === 'string'
    ? node
    : ((node as { children?: unknown[] }).children ?? []).map(textOf).join('')

// The band's row whole, read as the surface took it: one it refuses fails the test.
const rowOf = async (ui: Drawing) => textOf(await ui.drawn())

// The innermost Text showing these words, with its own props.
const partOf = async (ui: Drawing, text: RegExp) =>
  (await ui.findAll({ type: 'Text', text })).at(-1)

const USAGE = {
  input_tokens: 1,
  output_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
}

test('the main loop on Fable runs at the mode effort', async ($, on) => {
  const sent: (TurnStepInput['effort'] | undefined)[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('agent.register', () => ({ value: { agent: 'effort-router:implementer' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // Stands for the engine: records the effort the request would go out with.
  on('turn.step', async function* (_, e) {
    sent.push(e.effort)

    return ANSWER
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  // A new session starts in impl: a low request is raised to high.
  for await (const _ of $.turn.step({ ...STEP, effort: 'low' })) void _

  await $.command.run(route('chat'))
  for await (const _ of $.turn.step(STEP)) void _

  await $.command.run(route('impl'))
  for await (const _ of $.turn.step({ ...STEP, effort: 'low' })) void _

  expect(sent.slice(-3)).toEqual(['high', 'low', 'high'])
})

test('other loops, models and raised levels are left alone', async ($, on) => {
  const sent: (TurnStepInput['effort'] | undefined)[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('turn.step', async function* (_, e) {
    sent.push(e.effort)

    return ANSWER
  })

  await $.command.run(route('chat'))

  // A subagent's loop, an Opus session, and a level the person raised.
  for await (const _ of $.turn.step({ ...STEP, agentId: 'a1' })) void _
  for await (const _ of $.turn.step({ ...STEP, model: 'claude-opus-5-5' }))
    void _
  for await (const _ of $.turn.step({ ...STEP, effort: 'xhigh' })) void _

  expect(sent).toEqual(['high', 'high', 'xhigh'])
})

test('/route reports the mode and pins it', async ($, on) => {
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))

  const pinned = await $.command.run(route('chat'))
  expect(pinned.text).toContain('Mode: chat (main loop at low effort), pinned.')

  const auto = await $.command.run(route('auto'))
  expect(auto.text).toContain('Mode: chat (main loop at low effort), chosen per message.')
})

test('a message is classified and an implementation gets the note', async ($, on) => {
  const asked: string[] = []
  let entered: { text: string; context?: readonly string[]; kind?: string } | undefined
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', (_, e) => {
    asked.push(e.prompt)

    return {
      value: {
        isAnswered: true,
        text: /refactor/.test(e.prompt) ? 'impl' : 'chat',
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    }
  })
  on('prompt.submit', (_, e) => {
    entered = { text: e.text, context: e.context, kind: e.origin?.kind }

    return { text: e.text, context: e.context }
  })

  await $.command.run(route('chat'))
  await $.command.run(route('auto'))

  await $.prompt.submit(typed('refactor the parser into two modules'))
  expect(entered?.kind).toBe('composer')
  expect(asked.length).toBe(1)
  expect(entered?.context?.[0]).toContain('effort-router:implementer')
  // A follow-up goes back to the implementer that made the change.
  expect(entered?.context?.[0]).toContain('goes back to that same implementer with SendMessage')

  await $.prompt.submit(typed('why is the sky blue?'))
  expect(asked.length).toBe(2)
  expect(entered?.context).toBeUndefined()
})

test('a classifier that times out keeps the mode in force', async ($, on) => {
  let context: readonly string[] | undefined
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => ({
    value: {
      isAnswered: false,
      reason: 'aborted',
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  }))
  on('prompt.submit', (_, e) => {
    context = e.context

    return { text: e.text, context: e.context }
  })

  // A new session is in impl, and stays there when the classifier is cut.
  await $.prompt.submit(typed('what does this function do?'))
  expect(context?.[0]).toContain('effort-router:implementer')

  const shown = await $.command.run(route())
  expect(shown.text).toContain('1 timed out')
})

test('a bare approval in impl makes no classifier call', async ($, on) => {
  let calls = 0
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('model.complete', () => {
    calls += 1

    return { value: { isAnswered: false, reason: 'empty-reply' } as never }
  })
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))

  await $.prompt.submit(typed('vas-y'))
  await $.prompt.submit(typed('Continue.'))

  expect(calls).toBe(0)
})

test(
  'each mode runs at its configured main effort',
  { options: { chat_main_effort: 'medium', design_main_effort: 'high', impl_main_effort: 'xhigh' } },
  async ($, on) => {
    const sent: string[] = []
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    on('turn.step', async function* (_, e) {
      sent.push(`${e.model} ${e.effort}`)

      return ANSWER
    })

    const chat = await $.command.run(route('chat'))
    expect(chat.text).toContain('Mode: chat (main loop at medium effort), pinned.')
    for await (const _ of $.turn.step(STEP)) void _

    await $.command.run(route('design'))
    for await (const _ of $.turn.step(STEP)) void _

    await $.command.run(route('impl'))
    for await (const _ of $.turn.step(STEP)) void _

    // A level the person raised stays.
    await $.command.run(route('chat'))
    for await (const _ of $.turn.step({ ...STEP, effort: 'max' })) void _

    expect(sent).toEqual([
      'claude-fable-5-2 medium',
      'claude-fable-5-2 high',
      'claude-fable-5-2 xhigh',
      'claude-fable-5-2 max',
    ])
  },
)

test(
  'the main loop keeps its model in every mode',
  { options: { main_model: '', sub_model: 'haiku' } },
  async ($, on) => {
    const models: string[] = []
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'fable[1m]' }))
    on('turn.step', async function* (_, e) {
      models.push(e.model)

      return ANSWER
    })

    for (const mode of ['chat', 'design', 'impl'] as const) {
      await $.command.run(route(mode))
      for await (const _ of $.turn.step(STEP)) void _
      for await (const _ of $.turn.step({ ...STEP, model: 'claude-opus-5-5' }))
        void _
    }

    expect(models).toEqual([
      'claude-fable-5-2',
      'claude-opus-5-5',
      'claude-fable-5-2',
      'claude-opus-5-5',
      'claude-fable-5-2',
      'claude-opus-5-5',
    ])
  },
)

test(
  'an empty main model routes every session model',
  { options: { main_model: '' } },
  async ($, on) => {
    const sent: (TurnStepInput['effort'] | undefined)[] = []
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    on('turn.step', async function* (_, e) {
      sent.push(e.effort)

      return ANSWER
    })

    await $.command.run(route('chat'))
    for await (const _ of $.turn.step({ ...STEP, model: 'claude-opus-5-5' }))
      void _

    expect(sent).toEqual(['low'])
  },
)

test(
  'the implementer is registered with the sub model and the impl sub effort',
  { options: { sub_model: 'sonnet', impl_sub_effort: 'medium' } },
  async ($, on) => {
    const specs: { name: string; model?: string; effort?: string | number }[] = []
    let context: readonly string[] | undefined
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    on('agent.register', (_, e) => {
      specs.push({ name: e.name, model: e.model, effort: e.effort })

      return { value: { agent: `effort-router:${e.name}` } }
    })
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('prompt.submit', (_, e) => {
      context = e.context

      return { text: e.text, context: e.context }
    })

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    expect(specs).toEqual([{ name: 'implementer', model: 'sonnet', effort: 'medium' }])

    await $.command.run(route('impl'))
    await $.prompt.submit(typed('add a retry to the fetch'))
    expect(context?.[0]).toContain('(model sonnet, medium effort by default)')

    const shown = await $.command.run(route())
    expect(shown.text).toContain(
      'Settings: main fable (chat low, design xhigh, impl high); implementer on sonnet at medium effort; classifier haiku (6000 ms, minimum confidence 0.6). Change them in /config.',
    )
  },
)

test(
  'an empty sub model leaves the implementer on the subagent default',
  { options: { sub_model: '' } },
  async ($, on) => {
    const specs: Record<string, unknown>[] = []
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    on('agent.register', (_, e) => {
      specs.push({ ...e })

      return { value: { agent: `effort-router:${e.name}` } }
    })
    on('session.start', (_, e) => ({ cwd: e.cwd }))

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    expect(specs.length).toBe(1)
    expect('model' in (specs[0] ?? {})).toBe(false)
    expect(specs[0]?.effort).toBe('high')
    expect(specs[0]?.description).toContain(
      "Runs on the session's subagent model at high effort",
    )

    const shown = await $.command.run(route())
    expect(shown.text).toContain(
      "implementer on the session's subagent model at high effort;",
    )
  },
)

test('/route shows the settings', async ($, on) => {
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))

  const shown = await $.command.run(route())
  expect(shown.text?.split('\n').at(-2)).toBe(
    'Settings: main fable (chat low, design xhigh, impl high); implementer on opus at high effort; classifier haiku (6000 ms, minimum confidence 0.6). Change them in /config.',
  )
})

// What the Agent tool hands `agent.spawn`, less what the engine fills.
const SPAWN = {
  tool_use_id: 'tu1',
  prompt: 'Find the parser.',
  description: 'find parser',
  subagentType: 'Explore',
  provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'claude-fable-5-2',
  background: false,
  fork: false,
} as const

test('other subagents keep their own model and effort', async ($, on) => {
  const calls: unknown[] = []
  const spawns: unknown[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  // Both stand for the engine: they record what reaches it.
  on('tool.call', { tool: 'Agent' }, (_, e) => {
    calls.push({ type: e.subagent_type, model: e.model, effort: e.effort })

    return { result: {} as never }
  })
  on('agent.spawn', (_, e) => {
    spawns.push({ type: e.subagentType, model: e.model })

    return { model: e.model ?? e.parentModel, agentId: 'a1' }
  })

  for (const mode of ['chat', 'design', 'impl'] as const) {
    await $.command.run(route(mode))
    await $.tool.call({ tool: 'Agent', description: 'find parser', prompt: 'Find the parser.', subagent_type: 'Explore' })
    await $.tool.call({ tool: 'Agent', description: 'review', prompt: 'Review.', model: 'haiku', effort: 'low' })
    await $.agent.spawn(SPAWN)
    await $.agent.spawn({ ...SPAWN, subagentType: 'general-purpose', model: 'sonnet' })
  }

  expect(calls).toEqual(
    Array(3)
      .fill([
        { type: 'Explore', model: undefined, effort: undefined },
        { type: undefined, model: 'haiku', effort: 'low' },
      ])
      .flat(),
  )
  expect(spawns).toEqual(
    Array(3)
      .fill([
        { type: 'Explore', model: undefined },
        { type: 'general-purpose', model: 'sonnet' },
      ])
      .flat(),
  )
})

test(
  'with delegation off, no agent is registered and no note is added',
  { options: { delegate: false } },
  async ($, on) => {
    let registered = 0
    let context: readonly string[] | undefined
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    on('agent.register', () => {
      registered += 1

      return { value: { agent: 'effort-router:implementer' } }
    })
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('prompt.submit', (_, e) => {
      context = e.context

      return { text: e.text, context: e.context }
    })

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await $.command.run(route('impl'))
    await $.prompt.submit(typed('add a retry to the fetch'))

    expect(registered).toBe(0)
    expect(context).toBeUndefined()

    // The band is the same with or without delegation.
    for (const surface of BAND_SURFACES) {
      const ui = await $.ui.mount({ ...BAND, surface })
      expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · high · pinned')
      await ui.unmount()
    }
  },
)

test('the band shows the mode and how the classifier routed the message, on every surface', async ($, on) => {
  let now = 0
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('session.messages', () => ({ value: [] }))
  // Each read is 1840 ms after the one before: the call took 1840 ms.
  on('clock.now', () => ({ value: (now += 1840) }))
  // Markup around the word is read past.
  on('model.complete', () => ({
    value: { isAnswered: true, text: '**chat** 0.92', usage: USAGE },
  }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))

  // Before any message: the initial mode, nothing routed yet.
  const before = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await rowOf(before)).toBe(' EFFORT ROUTER  ● impl · high')

  await $.prompt.submit(typed('pourquoi il y a une icone d’alerte ?'))

  // The write redrew the row already on screen.
  expect(await rowOf(before)).toBe(
    ' EFFORT ROUTER  ● chat · low · classifier: chat 0.92 in 1840 ms',
  )
  await before.unmount()

  for (const surface of BAND_SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })

    expect(await rowOf(ui)).toBe(
      ' EFFORT ROUTER  ● chat · low · classifier: chat 0.92 in 1840 ms',
    )
    const badge = await partOf(ui, /EFFORT ROUTER/)
    expect(badge?.text).toBe(' EFFORT ROUTER ')
    expect(badge?.props).toMatchObject({ color: 'claude', inverse: true, weight: 'bold' })
    const mode = await partOf(ui, /● chat/)
    expect(mode?.text).toBe('● chat')
    expect(mode?.props).toMatchObject({ color: 'planMode', weight: 'bold' })
    expect((await partOf(ui, /^ · low$/))?.props.dimColor).toBe(true)
    expect((await partOf(ui, /classifier:/))?.props.dimColor).toBe(true)
    await ui.unmount()
  }

  const shown = await $.command.run(route())
  expect(shown.text).toContain('Last message: classifier: chat 0.92 in 1840 ms.')
})

test(
  'with verbose off the band leaves out how the message was routed',
  { options: { verbose: false } },
  async ($, on) => {
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    on('session.messages', () => ({ value: [] }))
    on('clock.now', () => ({ value: 0 }))
    // An unsure answer would otherwise show in the warning colour.
    on('model.complete', () => ({
      value: { isAnswered: true, text: 'chat 0.55', usage: USAGE },
    }))
    on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))

    await $.prompt.submit(typed('et sinon ?'))

    for (const surface of BAND_SURFACES) {
      const ui = await $.ui.mount({ ...BAND, surface })

      expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · high')
      await ui.unmount()
    }

    // The report still says it.
    const shown = await $.command.run(route())
    expect(shown.text).toContain('Last message: classifier unsure: chat 0.55 < 0.6, kept impl.')
  },
)

test('a timeout is recorded, and the band and /route say so', async ($, on) => {
  let now = 0
  const written: unknown[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.set', (_, e, next) => {
    if (e.key === 'last') {
      written.push(e.value)
    }

    return next(e)
  })
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: (now += 6000) }))
  on('model.complete', () => ({
    value: { isAnswered: false, reason: 'aborted', usage: USAGE },
  }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))

  await $.prompt.submit(typed('je viens d’installer effort-router, peux tu vérifier ?'))

  expect(written).toEqual([
    { shape: 'last-2', value: { how: 'timeout', ms: 6000, kept: 'impl' } },
  ])

  for (const surface of BAND_SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await rowOf(ui)).toBe(
      ' EFFORT ROUTER  ● impl · high · classifier timed out (6000 ms), kept impl',
    )
    const last = await partOf(ui, /timed out/)
    expect(last?.text).toBe('classifier timed out (6000 ms), kept impl')
    // The mode was not decided: the words stand out from the dim ones.
    expect(last?.props.color).toBe('warning')
    expect(last?.props.dimColor).toBeUndefined()
    await ui.unmount()
  }

  const shown = await $.command.run(route())
  expect(shown.text).toContain('1 timed out')
  expect(shown.text).toContain('Last message: classifier timed out (6000 ms), kept impl.')
})

test('a failed call names what went wrong', async ($, on) => {
  const replies = [
    { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: USAGE },
    { isAnswered: false, reason: 'empty-reply', usage: USAGE },
    { isAnswered: true, text: 'This message asks a question about the mod.', usage: USAGE },
  ]
  const seen: string[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => ({ value: replies.shift() as never }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))

  for (const text of ['one', 'two', 'three']) {
    await $.prompt.submit(typed(text))
    seen.push((await $.command.run(route())).text?.split('\n')[2] ?? '')
  }

  expect(seen).toEqual([
    'Last message: classifier failed: api-error 529 overloaded, kept impl.',
    'Last message: classifier failed: empty-reply, kept impl.',
    'Last message: classifier failed: unreadable answer "This message asks a question about the m", kept impl.',
  ])
})

test('the band yields to a survey', async ($, on) => {
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))

  const ui = await $.ui.mount({
    ...BAND,
    surface: 'terminal',
    props: { ...BAND.props, hasSurvey: true },
  })

  expect(await ui.keepsBeneath()).toBe(true)
  expect(await ui.find({ type: 'Text', text: /impl/ })).toBeUndefined()
  await ui.unmount()
})

test('a pinned mode says so once', async ($, on) => {
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))

  await $.command.run(route('chat'))
  await $.prompt.submit(typed('explain the parser'))

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● chat · low · pinned')
  expect((await partOf(ui, /pinned/))?.props.dimColor).toBe(true)

  // The pin lifted, the band still says how that message was routed.
  await $.command.run(route('auto'))
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● chat · low · pinned')
  await ui.unmount()
})

test('a last message an earlier version stored is declined', async ($, on) => {
  // What the version before the confidence wrote stays through the reload,
  // under its tag: a classifier record with no confidence.
  on('state.get', ($, e, next) =>
    e.key === 'last'
      ? {
          value: {
            value: { shape: 'last-1', value: { how: 'classifier', mode: 'chat', ms: 1840 } },
            version: 1,
          },
        }
      : next(e),
  )
  on('session.model', () => ({ value: 'claude-fable-5-2' }))

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · high')
  await ui.unmount()
})

test('a confident answer switches the mode and shows its confidence', async ($, on) => {
  let context: readonly string[] | undefined
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => ({
    value: { isAnswered: true, text: 'impl 0.8', usage: USAGE },
  }))
  on('prompt.submit', (_, e) => {
    context = e.context

    return { text: e.text, context: e.context }
  })

  await $.command.run(route('chat'))
  await $.command.run(route('auto'))
  await $.prompt.submit(typed('add a retry to the fetch'))

  expect(context?.[0]).toContain('effort-router:implementer')
  const shown = await $.command.run(route())
  expect(shown.text).toContain('Mode: impl (main loop at high effort), chosen per message.')
  expect(shown.text).toContain('Last message: classifier: impl 0.80 in 0 ms.')
  expect(shown.text).toContain('0 unsure')
})

test('an answer below the minimum confidence keeps the mode in force', async ($, on) => {
  let now = 0
  let context: readonly string[] | undefined
  const written: unknown[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.set', (_, e, next) => {
    if (e.key === 'last') {
      written.push(e.value)
    }

    return next(e)
  })
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: (now += 1840) }))
  on('model.complete', () => ({
    value: { isAnswered: true, text: 'chat 0.55', usage: USAGE },
  }))
  on('prompt.submit', (_, e) => {
    context = e.context

    return { text: e.text, context: e.context }
  })

  // A new session is in impl, and stays there on an unsure chat.
  await $.prompt.submit(typed('et si on regardait le parser ?'))

  expect(context?.[0]).toContain('effort-router:implementer')
  expect(written).toEqual([
    {
      shape: 'last-2',
      value: { how: 'unsure', mode: 'chat', confidence: 0.55, ms: 1840, kept: 'impl' },
    },
  ])

  for (const surface of BAND_SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await rowOf(ui)).toBe(
      ' EFFORT ROUTER  ● impl · high · classifier unsure: chat 0.55 < 0.6, kept impl',
    )
    const last = await partOf(ui, /unsure/)
    expect(last?.text).toBe('classifier unsure: chat 0.55 < 0.6, kept impl')
    // The mode was not decided: the words stand out from the dim ones.
    expect(last?.props.color).toBe('warning')
    expect(last?.props.dimColor).toBeUndefined()
    await ui.unmount()
  }

  const shown = await $.command.run(route())
  expect(shown.text).toContain('Mode: impl (main loop at high effort), chosen per message.')
  // The call answered in time: its duration counts with the others.
  expect(shown.text).toContain('1 classifier calls: median 1840 ms')
  expect(shown.text).toContain('0 failed, 1 unsure,')
  expect(shown.text).toContain('Last message: classifier unsure: chat 0.55 < 0.6, kept impl.')
  expect(shown.text).toContain('classifier haiku (6000 ms, minimum confidence 0.6)')
})

test('a one-word answer with no confidence still routes', async ($, on) => {
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => ({
    value: { isAnswered: true, text: 'chat', usage: USAGE },
  }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))

  await $.prompt.submit(typed('why is the sky blue?'))

  const shown = await $.command.run(route())
  expect(shown.text).toContain('Mode: chat (main loop at low effort), chosen per message.')
  expect(shown.text).toContain('Last message: classifier: chat 1.00 in 0 ms.')
})

test(
  'a minimum confidence of 0 accepts every answer',
  { options: { classifier_min_confidence: 0 } },
  async ($, on) => {
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    on('session.messages', () => ({ value: [] }))
    on('clock.now', () => ({ value: 1000 }))
    on('model.complete', () => ({
      value: { isAnswered: true, text: 'chat 0.1', usage: USAGE },
    }))
    on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))

    await $.prompt.submit(typed('hmm, the parser'))

    const shown = await $.command.run(route())
    expect(shown.text).toContain('Mode: chat (main loop at low effort), chosen per message.')
    expect(shown.text).toContain('Last message: classifier: chat 0.10 in 0 ms.')
    expect(shown.text).toContain('(6000 ms, minimum confidence 0)')
  },
)

test('a confidence is read with a comma, a leading point or as a percentage', async ($, on) => {
  const replies = ['`chat` 0,9', 'impl: 90%', 'chat .9', '**impl** (confidence 1)']
  const seen: (string | undefined)[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => ({
    value: { isAnswered: true, text: replies.shift() ?? '', usage: USAGE },
  }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))

  for (const text of ['one', 'two', 'three', 'four']) {
    await $.prompt.submit(typed(text))
    seen.push((await $.command.run(route())).text?.split('\n')[2])
  }

  expect(seen).toEqual([
    'Last message: classifier: chat 0.90 in 0 ms.',
    'Last message: classifier: impl 0.90 in 0 ms.',
    'Last message: classifier: chat 0.90 in 0 ms.',
    'Last message: classifier: impl 1.00 in 0 ms.',
  ])
})

test('a design answer runs the main loop at the design effort with no note', async ($, on) => {
  const sent: (TurnStepInput['effort'] | undefined)[] = []
  let context: readonly string[] | undefined = ['unset']
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => ({
    value: { isAnswered: true, text: 'design 0.9', usage: USAGE },
  }))
  on('prompt.submit', (_, e) => {
    context = e.context

    return { text: e.text, context: e.context }
  })
  on('turn.step', async function* (_, e) {
    sent.push(e.effort)

    return ANSWER
  })

  await $.prompt.submit(typed('how should we split the parser? compare two approaches'))
  for await (const _ of $.turn.step(STEP)) void _

  expect(context).toBeUndefined()
  expect(sent).toEqual(['xhigh'])
  const shown = await $.command.run(route())
  expect(shown.text).toContain('Mode: design (main loop at xhigh effort), chosen per message.')
  expect(shown.text).toContain('Last message: classifier: design 0.90 in 0 ms.')
})

test('/route design pins it and the band shows it', async ($, on) => {
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))

  const pinned = await $.command.run(route('design'))
  expect(pinned.text).toContain('Mode: design (main loop at xhigh effort), pinned.')
  expect(pinned.text).toContain('Usage: /route auto | chat | design | impl')

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● design · xhigh · pinned')
  const mode = await partOf(ui, /● design/)
  expect(mode?.props).toMatchObject({ color: 'claude', weight: 'bold' })
  await ui.unmount()
})

test(
  'design runs at its configured main effort on the session model',
  { options: { design_main_effort: 'medium' } },
  async ($, on) => {
    const sent: string[] = []
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    on('turn.step', async function* (_, e) {
      sent.push(`${e.model} ${e.effort}`)

      return ANSWER
    })

    const shown = await $.command.run(route('design'))
    expect(shown.text).toContain('Mode: design (main loop at medium effort), pinned.')
    for await (const _ of $.turn.step(STEP)) void _

    expect(sent).toEqual(['claude-fable-5-2 medium'])
  },
)

test('an unsure design answer keeps the mode in force', async ($, on) => {
  let context: readonly string[] | undefined
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => ({
    value: { isAnswered: true, text: 'design 0.4', usage: USAGE },
  }))
  on('prompt.submit', (_, e) => {
    context = e.context

    return { text: e.text, context: e.context }
  })

  await $.prompt.submit(typed('et pour le cache ?'))

  expect(context?.[0]).toContain('effort-router:implementer')
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await rowOf(ui)).toBe(
    ' EFFORT ROUTER  ● impl · high · classifier unsure: design 0.40 < 0.6, kept impl',
  )
  await ui.unmount()
})

test('design raises a session at high to xhigh and leaves xhigh and max alone', async ($, on) => {
  const sent: (TurnStepInput['effort'] | undefined)[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('turn.step', async function* (_, e) {
    sent.push(e.effort)

    return ANSWER
  })

  await $.command.run(route('design'))
  for (const effort of ['high', 'xhigh', 'max'] as const) {
    for await (const _ of $.turn.step({ ...STEP, effort })) void _
  }

  expect(sent).toEqual(['xhigh', 'xhigh', 'max'])
})

test('the band shows what the main loop last ran with', async ($, on) => {
  const written: unknown[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.set', (_, e, next) => {
    if (e.key === 'sent') {
      written.push(e.value)
    }

    return next(e)
  })
  on('turn.step', async function* (_, e) {
    return { ...ANSWER, index: e.index }
  })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const before = await $.command.run(route())
  expect(before.text).toContain('Main loop has not run yet.')

  // A turn of three steps writes once.
  for (let index = 0; index < 3; index += 1) {
    for await (const _ of $.turn.step({ ...STEP, index })) void _
  }
  expect(written).toEqual([{ mode: 'impl', model: 'claude-fable-5-2', effort: 'high' }])
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · fable-5-2 · high')

  // An effort the person raised shows as it went out.
  for await (const _ of $.turn.step({ ...STEP, effort: 'max' })) void _
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · fable-5-2 · max')
  const shown = await $.command.run(route())
  expect(shown.text).toContain('Main loop last ran on claude-fable-5-2 at max effort.')

  // Another mode shows its route until its first request.
  await $.command.run(route('chat'))
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● chat · low · pinned')
  for await (const _ of $.turn.step(STEP)) void _
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● chat · fable-5-2 · low · pinned')
  await ui.unmount()
})

// What a model switch hands its hook, less the envelope the engine stamps.
const SWITCH = {
  requested_model: 'fable',
  source: 'command',
  context_tokens: 0,
  prompt_cache_warm: false,
  cache_ttl: '5m',
  estimated_cache_write_usd: 0,
  pricing: 'catalog',
} as const

test('a session on a model that is not routed is left alone and says so', async ($, on) => {
  let calls = 0
  let context: readonly string[] | undefined = ['unset']
  const written: string[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('state.set', (_, e, next) => {
    written.push(e.key)

    return next(e)
  })
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => {
    calls += 1

    return { value: { isAnswered: true, text: 'chat 0.9', usage: USAGE } }
  })
  on('prompt.submit', (_, e) => {
    context = e.context

    return { text: e.text, context: e.context }
  })

  // A new session is in impl: on a routed model it would get the note.
  await $.prompt.submit(typed('add a retry to the fetch'))
  expect(calls).toBe(0)
  expect(context).toBeUndefined()
  expect(written).toEqual([])

  for (const surface of BAND_SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await rowOf(ui)).toBe(
      ' EFFORT ROUTER  not routed · opus-5-5 · only models matching "fable"',
    )
    // The badge is there, muted: dim and in no colour.
    const badge = await partOf(ui, /EFFORT ROUTER/)
    expect(badge?.text).toBe(' EFFORT ROUTER ')
    expect(badge?.props).toMatchObject({ dimColor: true, inverse: true })
    expect(badge?.props.color).toBeUndefined()
    const row = await partOf(ui, /not routed/)
    expect(row?.props.dimColor).toBe(true)
    expect(row?.props.color).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /●/ })).toBeUndefined()
    await ui.unmount()
  }

  const shown = await $.command.run(route())
  expect(shown.text?.split('\n')[0]).toBe(
    'Not routed: this session runs on claude-opus-5-5, and only models matching "fable" are routed. Its messages go through untouched.',
  )
  expect(shown.text).toContain('Mode: impl (main loop at high effort), chosen per message.')
  expect(shown.text).toContain('Last message: no message routed yet.')

  // A pin is recorded, and said to wait for a routed model.
  const pinned = await $.command.run(route('chat'))
  expect(pinned.text).toContain(
    'Mode: chat (main loop at low effort), pinned; the pin takes effect only on a routed model.',
  )
  expect(written).toEqual(['pin', 'mode'])
})

test('a switch to a routed model draws the band again and routes', async ($, on) => {
  let model = 'claude-opus-5-5'
  let calls = 0
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: model }))
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => {
    calls += 1

    return { value: { isAnswered: true, text: 'chat 0.9', usage: USAGE } }
  })
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  // No settings hook: the switch's chain ends here.
  on('classic.PostModelSwitch', () => ({}))

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await rowOf(ui)).toBe(
    ' EFFORT ROUTER  not routed · opus-5-5 · only models matching "fable"',
  )

  // `/model fable`: the session now answers with the alias `/model` shows.
  model = 'fable'
  await $.classic.PostModelSwitch({
    ...SWITCH,
    from_model: 'claude-opus-5-5',
    to_model: 'claude-fable-5-2',
  })
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · high')

  await $.prompt.submit(typed('why is the sky blue?'))
  expect(calls).toBe(1)
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● chat · low · classifier: chat 0.90 in 0 ms')
  await ui.unmount()

  const shown = await $.command.run(route())
  expect(shown.text?.split('\n')[0]).toBe(
    'Mode: chat (main loop at low effort), chosen per message.',
  )
})

test(
  'a main model written as a full id matches the alias the session shows',
  { options: { main_model: 'claude-fable-5-2' } },
  async ($, on) => {
    let context: readonly string[] | undefined
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'fable[1m]' }))
    on('prompt.submit', (_, e) => {
      context = e.context

      return { text: e.text, context: e.context }
    })

    // A bare approval in impl: routed, so it gets the note with no call.
    await $.prompt.submit(typed('vas-y'))
    expect(context?.[0]).toContain('effort-router:implementer')

    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · high · bare approval, kept impl')
    await ui.unmount()
  },
)

test(
  'an empty main model routes a session on any model',
  { options: { main_model: '' } },
  async ($, on) => {
    let calls = 0
    let context: readonly string[] | undefined
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('session.messages', () => ({ value: [] }))
    on('clock.now', () => ({ value: 1000 }))
    on('model.complete', () => {
      calls += 1

      return { value: { isAnswered: true, text: 'impl 0.9', usage: USAGE } }
    })
    on('prompt.submit', (_, e) => {
      context = e.context

      return { text: e.text, context: e.context }
    })

    await $.prompt.submit(typed('add a retry to the fetch'))
    expect(calls).toBe(1)
    expect(context?.[0]).toContain('effort-router:implementer')

    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · high · classifier: impl 0.90 in 0 ms')
    await ui.unmount()

    const shown = await $.command.run(route())
    expect(shown.text?.split('\n')[0]).toBe(
      'Mode: impl (main loop at high effort), chosen per message.',
    )
    expect(shown.text).toContain('Settings: main any model (chat low, design xhigh, impl high);')
  },
)

// atelier's own word on whether it is on, the session value
// `{ plugin: 'atelier', key: 'enabled' }`, as effort-router reads it. Taken as a
// plain address: the tests do not depend on how the mod types a value that is
// not its own.
const isAtelierRead = (e: { plugin: string; key: string }) =>
  e.plugin === 'atelier' && e.key === 'enabled'

// What the band and `/route` say while atelier is on.
const OFF_ROW = ' EFFORT ROUTER  off · atelier is on'
const OFF_LINE =
  "Off: atelier is on in this session, and effort-router steps aside while it is: no classifier call, no note, and the main loop's effort is left alone. /atelier off brings it back."

// The implementer type as the engine offers it to a model, in an agent listing
// or at dispatch.
const OFFER = {
  agent: 'effort-router:implementer',
  description: 'Implements a code change from a brief.',
  source: 'plugin',
  provider: { plugin: 'effort-router', tier: 'user' },
} as const

test('while atelier is on, a typed message goes on untouched', async ($, on) => {
  let calls = 0
  const entered: { text: string; context?: readonly string[] }[] = []
  const written: string[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: true, version: 1 } } : next(e),
  )
  on('state.set', (_, e, next) => {
    written.push(e.key)

    return next(e)
  })
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => {
    calls += 1

    return { value: { isAnswered: true, text: 'impl 0.9', usage: USAGE } }
  })
  on('prompt.submit', (_, e) => {
    entered.push({ text: e.text, context: e.context })

    return { text: e.text, context: e.context }
  })

  // A new session is in impl: with atelier off both get the note, the first
  // after a classifier call, the second as a bare approval.
  await $.prompt.submit(typed('refactor the parser into two modules'))
  await $.prompt.submit(typed('vas-y'))
  // What the prompt already carries stays as it came.
  await $.prompt.submit({
    text: 'add a retry to the fetch',
    origin: { kind: 'composer' },
    wait: false,
    context: ['from another mod'],
  } as never)

  expect(calls).toBe(0)
  expect(entered.map(prompt => prompt.text)).toEqual([
    'refactor the parser into two modules',
    'vas-y',
    'add a retry to the fetch',
  ])
  expect(entered.map(prompt => prompt.context)).toEqual([
    undefined,
    undefined,
    ['from another mod'],
  ])
  // None of mode, pin, stats or last.
  expect(written).toEqual([])
})

test("while atelier is on, the main loop keeps the session's own effort", async ($, on) => {
  const sent: string[] = []
  const written: unknown[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: true, version: 1 } } : next(e),
  )
  on('state.set', (_, e, next) => {
    if (e.key === 'sent') {
      written.push(e.value)
    }

    return next(e)
  })
  // Stands for the engine: records what the request would go out with.
  on('turn.step', async function* (_, e) {
    sent.push(`${e.model} ${e.effort}`)

    return ANSWER
  })

  // Pinned to chat, a request at high would go out at low.
  await $.command.run(route('chat'))
  for await (const _ of $.turn.step(STEP)) void _

  // Pinned to impl, a request at low would be raised to high.
  await $.command.run(route('impl'))
  for await (const _ of $.turn.step({ ...STEP, effort: 'low' })) void _

  expect(sent).toEqual(['claude-fable-5-2 high', 'claude-fable-5-2 low'])
  expect(written).toEqual([])
})

test('while atelier is on, the band says the router is off, on every surface', async ($, on) => {
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: true, version: 1 } } : next(e),
  )

  // A pin is recorded, and the row does not show it.
  await $.command.run(route('chat'))

  for (const surface of BAND_SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await rowOf(ui)).toBe(OFF_ROW)
    // The badge is muted, as the not-routed row has it: dim and in no colour.
    const badge = await partOf(ui, /EFFORT ROUTER/)
    expect(badge?.text).toBe(' EFFORT ROUTER ')
    expect(badge?.props).toMatchObject({ dimColor: true, inverse: true })
    expect(badge?.props.color).toBeUndefined()
    const why = await partOf(ui, /atelier is on/)
    expect(why?.text).toBe(' off · atelier is on')
    expect(why?.props.dimColor).toBe(true)
    expect(why?.props.color).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /●/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('while atelier is on, the band still yields to a survey', async ($, on) => {
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: true, version: 1 } } : next(e),
  )

  const ui = await $.ui.mount({
    ...BAND,
    surface: 'terminal',
    props: { ...BAND.props, hasSurvey: true },
  })

  expect(await ui.keepsBeneath()).toBe(true)
  expect(await ui.find({ type: 'Text', text: /atelier/ })).toBeUndefined()
  await ui.unmount()
})

test('on a model that is not routed, the not-routed row wins over the atelier one', async ($, on) => {
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: true, version: 1 } } : next(e),
  )

  for (const surface of BAND_SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await rowOf(ui)).toBe(
      ' EFFORT ROUTER  not routed · opus-5-5 · only models matching "fable"',
    )
    expect(await ui.find({ type: 'Text', text: /atelier/ })).toBeUndefined()
    await ui.unmount()
  }

  // The report says both, atelier first.
  const lines = (await $.command.run(route())).text?.split('\n') ?? []
  expect(lines[0]).toBe(OFF_LINE)
  expect(lines[1]).toBe(
    'Not routed: this session runs on claude-opus-5-5, and only models matching "fable" are routed. Its messages go through untouched.',
  )
  // The Mode line is the atelier one, on a model that is not routed too.
  expect(lines[2]).toBe('Mode: impl, chosen per message; it applies once atelier is off.')
})

test('the implementer is offered to no model while atelier is on', async ($, on) => {
  let isAtelierOn: boolean | undefined = true
  const reached: string[] = []
  on('state.get', (_, e, next) =>
    isAtelierRead(e)
      ? { value: { value: isAtelierOn, version: isAtelierOn === undefined ? 0 : 1 } }
      : next(e),
  )
  // Stands for the engine, which offers every type: records the offers that
  // reach it.
  on('agent.offer', (_, e) => {
    reached.push(e.agent)

    return { isOffered: true }
  })

  // In a listing or at dispatch, and to resume an implementer.
  expect(await $.agent.offer(OFFER)).toEqual({ isOffered: false })
  expect(await $.agent.offer({ ...OFFER, agentId: 'a1' })).toEqual({ isOffered: false })

  // Another type is not effort-router's to answer: its offer goes on.
  expect(
    await $.agent.offer({
      agent: 'Explore',
      description: 'Finds code.',
      source: 'built-in',
      provider: { plugin: 'engine', tier: 'core' },
    }),
  ).toEqual({ isOffered: true })
  expect(reached).toEqual(['Explore'])

  // `/atelier off`: the type is back, with nothing to reload.
  isAtelierOn = false
  expect(await $.agent.offer(OFFER)).toEqual({ isOffered: true })
  expect(await $.agent.offer({ ...OFFER, agentId: 'a1' })).toEqual({ isOffered: true })

  // A value atelier never wrote.
  isAtelierOn = undefined
  expect(await $.agent.offer(OFFER)).toEqual({ isOffered: true })
  expect(reached).toEqual([
    'Explore',
    'effort-router:implementer',
    'effort-router:implementer',
    'effort-router:implementer',
  ])
})

test('the implementer is offered where atelier is not installed', async ($, on) => {
  const reached: string[] = []
  on('agent.offer', (_, e) => {
    reached.push(e.agent)

    return { isOffered: true }
  })

  expect(await $.agent.offer(OFFER)).toEqual({ isOffered: true })
  expect(await $.agent.offer({ ...OFFER, agentId: 'a1' })).toEqual({ isOffered: true })
  expect(
    await $.agent.offer({
      agent: 'Explore',
      description: 'Finds code.',
      source: 'built-in',
      provider: { plugin: 'engine', tier: 'core' },
    }),
  ).toEqual({ isOffered: true })
  expect(reached).toEqual([
    'effort-router:implementer',
    'effort-router:implementer',
    'Explore',
  ])
})

test("an offer goes through when the read of atelier's value fails", async ($, on) => {
  let refused = 0
  on('state.get', (_, e, next) => {
    if (isAtelierRead(e)) {
      refused += 1
      throw new Error('refused')
    }

    return next(e)
  })
  on('agent.offer', () => ({ isOffered: true }))

  expect(await $.agent.offer(OFFER)).toEqual({ isOffered: true })
  // The value was asked for, and the failed read hid nothing.
  expect(refused).toBeGreaterThan(0)
})

test('while atelier is on, the session still registers the command and the implementer', async ($, on) => {
  const commands: string[] = []
  const agents: string[] = []
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: true, version: 1 } } : next(e),
  )
  on('command.register', (_, e) => {
    commands.push(e.name)

    return { value: { command: e.name } }
  })
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('agent.register', (_, e) => {
    agents.push(e.name)

    return { value: { agent: `effort-router:${e.name}` } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  // atelier may go off later in the session: the offer is what hides the agent.
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect(commands).toEqual(['route'])
  expect(agents).toEqual(['implementer'])
})

test('while atelier is on, /route says the router is off and still records a pin', async ($, on) => {
  let isAtelierOn = true
  const sent: (TurnStepInput['effort'] | undefined)[] = []
  const stored: Record<string, unknown> = {}
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: isAtelierOn, version: 1 } } : next(e),
  )
  on('state.set', (_, e, next) => {
    stored[e.key] = e.value

    return next(e)
  })
  on('turn.step', async function* (_, e) {
    sent.push(e.effort)

    return ANSWER
  })

  // The line comes first. The Mode line says when the mode applies, the line
  // on the main loop is left out, and the rest is as it is with atelier off.
  const shown = (await $.command.run(route())).text?.split('\n') ?? []
  expect(shown[0]).toBe(OFF_LINE)
  expect(shown[1]).toBe('Mode: impl, chosen per message; it applies once atelier is off.')
  expect(shown[3]).toBe('Last message: no message routed yet.')
  expect(shown.filter(line => line.startsWith('Main loop'))).toEqual([])
  expect(shown.length).toBe(6)
  expect(shown.at(-2)).toBe(
    'Settings: main fable (chat low, design xhigh, impl high); implementer on opus at high effort; classifier haiku (6000 ms, minimum confidence 0.6). Change them in /config.',
  )
  expect(shown.at(-1)).toBe('Usage: /route auto | chat | design | impl')
  expect(stored).toEqual({})

  const pinned = (await $.command.run(route('chat'))).text?.split('\n') ?? []
  expect(pinned[0]).toBe(OFF_LINE)
  expect(pinned[1]).toBe('Mode: chat, pinned; it applies once atelier is off.')
  expect(stored).toEqual({ pin: 'chat', mode: 'chat' })

  // `/atelier off`: the pin made meanwhile applies.
  isAtelierOn = false
  const back = (await $.command.run(route())).text?.split('\n') ?? []
  expect(back[0]).toBe('Mode: chat (main loop at low effort), pinned.')
  for await (const _ of $.turn.step(STEP)) void _
  expect(sent).toEqual(['low'])
})

test('atelier read as off: a message is classified and noted as today', async ($, on) => {
  const asked: string[] = []
  const sent: (TurnStepInput['effort'] | undefined)[] = []
  let context: readonly string[] | undefined
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  // atelier is installed, and off.
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: false, version: 1 } } : next(e),
  )
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', (_, e) => {
    asked.push(e.prompt)

    return { value: { isAnswered: true, text: 'impl 0.9', usage: USAGE } }
  })
  on('prompt.submit', (_, e) => {
    context = e.context

    return { text: e.text, context: e.context }
  })
  on('turn.step', async function* (_, e) {
    sent.push(e.effort)

    return ANSWER
  })

  await $.command.run(route('chat'))
  await $.command.run(route('auto'))
  await $.prompt.submit(typed('refactor the parser into two modules'))

  expect(asked.length).toBe(1)
  expect(context?.[0]).toContain('effort-router:implementer')

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · high · classifier: impl 0.90 in 0 ms')
  await ui.unmount()

  for await (const _ of $.turn.step({ ...STEP, effort: 'low' })) void _
  expect(sent).toEqual(['high'])

  const shown = await $.command.run(route())
  expect(shown.text?.split('\n')[0]).toBe(
    'Mode: impl (main loop at high effort), chosen per message.',
  )
  expect(shown.text).toContain('Last message: classifier: impl 0.90 in 0 ms.')
})

test("a read of atelier's value that throws: the router routes as today", async ($, on) => {
  const asked: string[] = []
  const sent: (TurnStepInput['effort'] | undefined)[] = []
  let context: readonly string[] | undefined
  let refused = 0
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.get', (_, e, next) => {
    if (isAtelierRead(e)) {
      refused += 1
      throw new Error('refused')
    }

    return next(e)
  })
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', (_, e) => {
    asked.push(e.prompt)

    return { value: { isAnswered: true, text: 'impl 0.9', usage: USAGE } }
  })
  on('prompt.submit', (_, e) => {
    context = e.context

    return { text: e.text, context: e.context }
  })
  on('turn.step', async function* (_, e) {
    sent.push(e.effort)

    return ANSWER
  })

  await $.command.run(route('chat'))
  await $.command.run(route('auto'))
  await $.prompt.submit(typed('refactor the parser into two modules'))

  // The value was asked for, and the failed read stopped nothing.
  expect(refused).toBeGreaterThan(0)
  expect(asked.length).toBe(1)
  expect(context?.[0]).toContain('effort-router:implementer')

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · high · classifier: impl 0.90 in 0 ms')
  await ui.unmount()

  for await (const _ of $.turn.step({ ...STEP, effort: 'low' })) void _
  expect(sent).toEqual(['high'])

  const shown = await $.command.run(route())
  expect(shown.text?.split('\n')[0]).toBe(
    'Mode: impl (main loop at high effort), chosen per message.',
  )
})

test('atelier turned on, then off: the router stops, and comes back as it was', async ($, on) => {
  let isAtelierOn = false
  let calls = 0
  let context: readonly string[] | undefined
  const sent: (TurnStepInput['effort'] | undefined)[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  // Read at each use: what atelier says now, not what it said at the start.
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: isAtelierOn, version: 1 } } : next(e),
  )
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => {
    calls += 1

    return { value: { isAnswered: true, text: 'impl 0.9', usage: USAGE } }
  })
  on('prompt.submit', (_, e) => {
    context = e.context

    return { text: e.text, context: e.context }
  })
  on('turn.step', async function* (_, e) {
    sent.push(e.effort)

    return ANSWER
  })

  // The row as a surface draws it now.
  const row = async () => {
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    const text = await rowOf(ui)
    await ui.unmount()

    return text
  }

  await $.prompt.submit(typed('add a retry to the fetch'))
  expect(calls).toBe(1)
  expect(context?.[0]).toContain('effort-router:implementer')
  expect(await row()).toBe(' EFFORT ROUTER  ● impl · high · classifier: impl 0.90 in 0 ms')

  // `/atelier on`.
  isAtelierOn = true
  await $.prompt.submit(typed('now cover it with a test'))
  for await (const _ of $.turn.step({ ...STEP, effort: 'low' })) void _
  expect(calls).toBe(1)
  expect(context).toBeUndefined()
  expect(sent).toEqual(['low'])
  expect(await row()).toBe(OFF_ROW)

  // `/atelier off`: the mode and the record of the last routed message are
  // the ones it had.
  isAtelierOn = false
  expect(await row()).toBe(' EFFORT ROUTER  ● impl · high · classifier: impl 0.90 in 0 ms')
  for await (const _ of $.turn.step({ ...STEP, effort: 'low' })) void _
  expect(sent).toEqual(['low', 'high'])
  await $.prompt.submit(typed('and a timeout to the retry'))
  expect(calls).toBe(2)
  expect(context?.[0]).toContain('effort-router:implementer')
})

for (const value of ['yes', 1] as const) {
  // Only `true` is on: any other value, a truthy one too, is not.
  test(`atelier's value read as ${JSON.stringify(value)}, not true: the router is on as today`, async ($, on) => {
    const asked: string[] = []
    const sent: (TurnStepInput['effort'] | undefined)[] = []
    const reached: string[] = []
    let context: readonly string[] | undefined
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    on('state.get', (_, e, next) =>
      isAtelierRead(e) ? { value: { value, version: 1 } } : next(e),
    )
    on('session.messages', () => ({ value: [] }))
    on('clock.now', () => ({ value: 1000 }))
    on('model.complete', (_, e) => {
      asked.push(e.prompt)

      return { value: { isAnswered: true, text: 'impl 0.9', usage: USAGE } }
    })
    on('prompt.submit', (_, e) => {
      context = e.context

      return { text: e.text, context: e.context }
    })
    on('turn.step', async function* (_, e) {
      sent.push(e.effort)

      return ANSWER
    })
    on('agent.offer', (_, e) => {
      reached.push(e.agent)

      return { isOffered: true }
    })

    expect(await $.agent.offer(OFFER)).toEqual({ isOffered: true })
    expect(await $.agent.offer({ ...OFFER, agentId: 'a1' })).toEqual({ isOffered: true })
    expect(reached).toEqual(['effort-router:implementer', 'effort-router:implementer'])

    await $.command.run(route('chat'))
    await $.command.run(route('auto'))
    await $.prompt.submit(typed('refactor the parser into two modules'))

    expect(asked.length).toBe(1)
    expect(context?.[0]).toContain('effort-router:implementer')

    for (const surface of BAND_SURFACES) {
      const ui = await $.ui.mount({ ...BAND, surface })
      expect(await rowOf(ui)).toBe(
        ' EFFORT ROUTER  ● impl · high · classifier: impl 0.90 in 0 ms',
      )
      await ui.unmount()
    }

    for await (const _ of $.turn.step({ ...STEP, effort: 'low' })) void _
    expect(sent).toEqual(['high'])

    const shown = await $.command.run(route())
    expect(shown.text?.split('\n')[0]).toBe(
      'Mode: impl (main loop at high effort), chosen per message.',
    )
  })
}

test('while atelier is on, each /route argument is still recorded', async ($, on) => {
  let isAtelierOn = true
  let calls = 0
  let stored: Record<string, unknown> = {}
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: isAtelierOn, version: 1 } } : next(e),
  )
  on('state.set', (_, e, next) => {
    stored[e.key] = e.value

    return next(e)
  })
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => {
    calls += 1

    return { value: { isAnswered: true, text: 'chat 0.9', usage: USAGE } }
  })
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))

  // What one `/route` writes, and the two lines its answer opens with.
  const run = async (arg: string) => {
    stored = {}
    const lines = (await $.command.run(route(arg))).text?.split('\n') ?? []

    return { stored, lines: lines.slice(0, 2) }
  }

  expect(await run('design')).toEqual({
    stored: { pin: 'design', mode: 'design' },
    lines: [OFF_LINE, 'Mode: design, pinned; it applies once atelier is off.'],
  })
  expect(await run('impl')).toEqual({
    stored: { pin: 'impl', mode: 'impl' },
    lines: [OFF_LINE, 'Mode: impl, pinned; it applies once atelier is off.'],
  })
  expect(await run('chat')).toEqual({
    stored: { pin: 'chat', mode: 'chat' },
    lines: [OFF_LINE, 'Mode: chat, pinned; it applies once atelier is off.'],
  })
  // The pin is lifted, and the mode stays the one in force, as today.
  expect(await run('auto')).toEqual({
    stored: { pin: 'auto' },
    lines: [OFF_LINE, 'Mode: chat, chosen per message; it applies once atelier is off.'],
  })

  // `/atelier off`: the pin lifted meanwhile applies, and the next message is
  // classified again.
  isAtelierOn = false
  const back = await $.command.run(route())
  expect(back.text?.split('\n')[0]).toBe(
    'Mode: chat (main loop at low effort), chosen per message.',
  )
  await $.prompt.submit(typed('why is the sky blue?'))
  expect(calls).toBe(1)
})

// What `/route` answers, as the engine takes it: the report's lines, and
// whether the text is for the person alone and so goes in no request.
const answerOf = (answer: { text?: string; isTextDisplayOnly?: boolean }) => ({
  lines: answer.text?.split('\n') ?? [],
  isForPersonOnly: answer.isTextDisplayOnly === true,
})

// The lines of a report that say what the main loop last ran with.
const mainLoopLines = (lines: readonly string[]) =>
  lines.filter(line => line.startsWith('Main loop'))

test('while atelier is on, the /route answer is for the person alone', async ($, on) => {
  let isAtelierOn: boolean | undefined = true
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e)
      ? { value: { value: isAtelierOn, version: isAtelierOn === undefined ? 0 : 1 } }
      : next(e),
  )

  // The bare report and each pin: the design lead reads none of them.
  for (const arg of [undefined, 'chat', 'design', 'impl', 'auto']) {
    const answer = answerOf(await $.command.run(route(arg)))
    expect(answer.lines[0]).toBe(OFF_LINE)
    expect(answer.isForPersonOnly).toBe(true)
  }

  // `/atelier off`: the answer is the model's to read again, as today.
  isAtelierOn = false
  for (const arg of [undefined, 'chat', 'design', 'impl', 'auto']) {
    const answer = answerOf(await $.command.run(route(arg)))
    expect(answer.lines[0]?.startsWith('Mode: ')).toBe(true)
    expect(answer.isForPersonOnly).toBe(false)
  }

  // A value atelier never wrote.
  isAtelierOn = undefined
  expect(answerOf(await $.command.run(route())).isForPersonOnly).toBe(false)

  // `/atelier on` again: read at each `/route`, not kept from the last one.
  isAtelierOn = true
  expect(answerOf(await $.command.run(route())).isForPersonOnly).toBe(true)
})

test('where atelier is not installed, the /route answer is not for the person alone', async ($, on) => {
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))

  for (const arg of [undefined, 'chat', 'design', 'impl', 'auto']) {
    const answer = answerOf(await $.command.run(route(arg)))
    expect(answer.lines[0]?.startsWith('Mode: ')).toBe(true)
    expect(answer.isForPersonOnly).toBe(false)
  }
})

test('while atelier is on, the report says when the mode applies and leaves the main loop out', async ($, on) => {
  let isAtelierOn = false
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: isAtelierOn, version: 1 } } : next(e),
  )
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => ({
    value: { isAnswered: true, text: 'impl 0.9', usage: USAGE },
  }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  on('turn.step', async function* () {
    return ANSWER
  })

  // With atelier off, a routed message and a request of the main loop: the
  // report then has a classifier call, a last message and a main loop to name.
  await $.prompt.submit(typed('add a retry to the fetch'))
  for await (const _ of $.turn.step({ ...STEP, effort: 'low' })) void _

  const off = answerOf(await $.command.run(route())).lines
  expect(off.length).toBe(6)
  expect(off[0]).toBe('Mode: impl (main loop at high effort), chosen per message.')
  expect(off[2]).toBe('Last message: classifier: impl 0.90 in 0 ms.')
  expect(off[3]).toBe('Main loop last ran on claude-fable-5-2 at high effort.')
  expect(off[5]).toBe('Usage: /route auto | chat | design | impl')
  // The classifier figures, the last message, the settings and the usage.
  const others = [off[1], off[2], off[4], off[5]]

  // `/atelier on`: the mode is named with no effort and as what applies later,
  // what the main loop last ran with is not said, and every other line stays.
  isAtelierOn = true
  const shown = answerOf(await $.command.run(route())).lines
  expect(shown).toEqual([
    OFF_LINE,
    'Mode: impl, chosen per message; it applies once atelier is off.',
    ...others,
  ])
  expect(mainLoopLines(shown)).toEqual([])

  // A pinned mode.
  for (const mode of ['design', 'chat', 'impl'] as const) {
    const pinned = answerOf(await $.command.run(route(mode))).lines
    expect(pinned).toEqual([
      OFF_LINE,
      `Mode: ${mode}, pinned; it applies once atelier is off.`,
      ...others,
    ])
    expect(mainLoopLines(pinned)).toEqual([])
  }

  // The pin lifted: the mode stays the one in force.
  const lifted = answerOf(await $.command.run(route('auto'))).lines
  expect(lifted).toEqual([
    OFF_LINE,
    'Mode: impl, chosen per message; it applies once atelier is off.',
    ...others,
  ])

  // `/atelier off`: the report is the one it was, character for character.
  isAtelierOn = false
  expect(answerOf(await $.command.run(route())).lines).toEqual(off)
  expect(answerOf(await $.command.run(route('design'))).lines).toEqual([
    'Mode: design (main loop at xhigh effort), pinned.',
    ...off.slice(1),
  ])
})

test('while atelier is on, a main loop that has not run is not reported either', async ($, on) => {
  let isAtelierOn = true
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: isAtelierOn, version: 1 } } : next(e),
  )

  const shown = answerOf(await $.command.run(route())).lines
  expect(shown[1]).toBe('Mode: impl, chosen per message; it applies once atelier is off.')
  expect(mainLoopLines(shown)).toEqual([])
  expect(shown.includes('Main loop has not run yet.')).toBe(false)

  // `/atelier off`: said as before.
  isAtelierOn = false
  const back = answerOf(await $.command.run(route())).lines
  expect(back[0]).toBe('Mode: impl (main loop at high effort), chosen per message.')
  expect(mainLoopLines(back)).toEqual(['Main loop has not run yet.'])
})

test(
  'while atelier is on, the Mode line names no effort, whatever the settings',
  { options: { chat_main_effort: 'medium', design_main_effort: 'high', impl_main_effort: 'xhigh' } },
  async ($, on) => {
    let isAtelierOn = true
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    on('state.get', (_, e, next) =>
      isAtelierRead(e) ? { value: { value: isAtelierOn, version: 1 } } : next(e),
    )

    expect(answerOf(await $.command.run(route())).lines[1]).toBe(
      'Mode: impl, chosen per message; it applies once atelier is off.',
    )
    expect(answerOf(await $.command.run(route('chat'))).lines[1]).toBe(
      'Mode: chat, pinned; it applies once atelier is off.',
    )

    // `/atelier off`: the effort is named again, the configured one.
    isAtelierOn = false
    expect(answerOf(await $.command.run(route())).lines[0]).toBe(
      'Mode: chat (main loop at medium effort), pinned.',
    )
  },
)

test('while atelier is on, the Mode line is the same on a model that is not routed', async ($, on) => {
  let isAtelierOn = true
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: isAtelierOn, version: 1 } } : next(e),
  )

  const NOT_ROUTED =
    'Not routed: this session runs on claude-opus-5-5, and only models matching "fable" are routed. Its messages go through untouched.'

  // A pin: nothing is said of a routed model, atelier being what holds it.
  const pinned = answerOf(await $.command.run(route('chat')))
  expect(pinned.lines.slice(0, 3)).toEqual([
    OFF_LINE,
    NOT_ROUTED,
    'Mode: chat, pinned; it applies once atelier is off.',
  ])
  expect(mainLoopLines(pinned.lines)).toEqual([])
  expect(pinned.isForPersonOnly).toBe(true)

  const lifted = answerOf(await $.command.run(route('auto')))
  expect(lifted.lines.slice(0, 3)).toEqual([
    OFF_LINE,
    NOT_ROUTED,
    'Mode: chat, chosen per message; it applies once atelier is off.',
  ])
  expect(mainLoopLines(lifted.lines)).toEqual([])
  expect(lifted.isForPersonOnly).toBe(true)

  // `/atelier off`: the not-routed report as before, its ending on the pin too.
  isAtelierOn = false
  const back = answerOf(await $.command.run(route('chat')))
  expect(back.lines.slice(0, 2)).toEqual([
    NOT_ROUTED,
    'Mode: chat (main loop at low effort), pinned; the pin takes effect only on a routed model.',
  ])
  expect(mainLoopLines(back.lines)).toEqual(['Main loop has not run yet.'])
  expect(back.isForPersonOnly).toBe(false)
})

// The "Not routed" line of a session on `claude-opus-5-5`, with the settings
// a test starts with.
const NOT_ROUTED_OPUS =
  'Not routed: this session runs on claude-opus-5-5, and only models matching "fable" are routed. Its messages go through untouched.'

test('while atelier is on, the whole report on a model that is not routed is the atelier-off one with the main loop left out', async ($, on) => {
  let isAtelierOn = false
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: isAtelierOn, version: 1 } } : next(e),
  )

  // With atelier off, the report of a new session on a model that is not
  // routed: seven lines, the main loop's among them.
  const off = answerOf(await $.command.run(route())).lines
  expect(off.length).toBe(7)
  expect(off[0]).toBe(NOT_ROUTED_OPUS)
  expect(off[1]).toBe('Mode: impl (main loop at high effort), chosen per message.')
  expect(off[3]).toBe('Last message: no message routed yet.')
  expect(off[4]).toBe('Main loop has not run yet.')
  expect(off[5]).toBe(
    'Settings: main fable (chat low, design xhigh, impl high); implementer on opus at high effort; classifier haiku (6000 ms, minimum confidence 0.6). Change them in /config.',
  )
  expect(off[6]).toBe('Usage: /route auto | chat | design | impl')
  // The classifier figures, the last message, the settings and the usage.
  const others = [off[2], off[3], off[5], off[6]]

  // `/atelier on`, the pin on `auto`: every line, and nothing else.
  isAtelierOn = true
  expect(answerOf(await $.command.run(route())).lines).toEqual([
    OFF_LINE,
    NOT_ROUTED_OPUS,
    'Mode: impl, chosen per message; it applies once atelier is off.',
    ...others,
  ])

  // A pinned mode.
  for (const mode of ['design', 'chat', 'impl'] as const) {
    expect(answerOf(await $.command.run(route(mode))).lines).toEqual([
      OFF_LINE,
      NOT_ROUTED_OPUS,
      `Mode: ${mode}, pinned; it applies once atelier is off.`,
      ...others,
    ])
  }

  // `/atelier off`: the report as before, with the pin made meanwhile.
  isAtelierOn = false
  expect(answerOf(await $.command.run(route())).lines).toEqual([
    NOT_ROUTED_OPUS,
    'Mode: impl (main loop at high effort), pinned; the pin takes effect only on a routed model.',
    ...off.slice(2),
  ])
})

test('while atelier is on, a main loop that ran before is left out on a model that is not routed too', async ($, on) => {
  let isAtelierOn = false
  let model = 'claude-fable-5-2'
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: model }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: isAtelierOn, version: 1 } } : next(e),
  )
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => ({
    value: { isAnswered: true, text: 'impl 0.9', usage: USAGE },
  }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  on('turn.step', async function* () {
    return ANSWER
  })

  // On a routed model with atelier off, a routed message and a request of the
  // main loop: the last request is recorded.
  await $.prompt.submit(typed('add a retry to the fetch'))
  for await (const _ of $.turn.step({ ...STEP, effort: 'low' })) void _
  expect(answerOf(await $.command.run(route())).lines[3]).toBe(
    'Main loop last ran on claude-fable-5-2 at high effort.',
  )

  // The session moves to a model that is not routed. With atelier off the
  // report still says what the main loop last ran with.
  model = 'claude-opus-5-5'
  const off = answerOf(await $.command.run(route())).lines
  expect(off.length).toBe(7)
  expect(off[0]).toBe(NOT_ROUTED_OPUS)
  expect(off[1]).toBe('Mode: impl (main loop at high effort), chosen per message.')
  expect(off[3]).toBe('Last message: classifier: impl 0.90 in 0 ms.')
  expect(off[4]).toBe('Main loop last ran on claude-fable-5-2 at high effort.')
  expect(off[5]).toBe(
    'Settings: main fable (chat low, design xhigh, impl high); implementer on opus at high effort; classifier haiku (6000 ms, minimum confidence 0.6). Change them in /config.',
  )
  expect(off[6]).toBe('Usage: /route auto | chat | design | impl')
  // The classifier figures, the last message, the settings and the usage.
  const others = [off[2], off[3], off[5], off[6]]

  // `/atelier on`, the pin on `auto`: no line on the main loop, and every
  // other line as the atelier-off report has it.
  isAtelierOn = true
  const shown = answerOf(await $.command.run(route())).lines
  expect(mainLoopLines(shown)).toEqual([])
  expect(shown).toEqual([
    OFF_LINE,
    NOT_ROUTED_OPUS,
    'Mode: impl, chosen per message; it applies once atelier is off.',
    ...others,
  ])

  // A pinned mode.
  const pinned = answerOf(await $.command.run(route('chat'))).lines
  expect(mainLoopLines(pinned)).toEqual([])
  expect(pinned).toEqual([
    OFF_LINE,
    NOT_ROUTED_OPUS,
    'Mode: chat, pinned; it applies once atelier is off.',
    ...others,
  ])

  // `/atelier off`, still pinned: the main loop's line is back, and the Mode
  // line ends on the routed model again.
  isAtelierOn = false
  expect(answerOf(await $.command.run(route())).lines).toEqual([
    NOT_ROUTED_OPUS,
    'Mode: chat (main loop at low effort), pinned; the pin takes effect only on a routed model.',
    ...off.slice(2),
  ])

  // `/atelier on` again, then the pin lifted: the same, with the mode in force.
  isAtelierOn = true
  expect(answerOf(await $.command.run(route())).lines).toEqual(pinned)
  const lifted = answerOf(await $.command.run(route('auto'))).lines
  expect(mainLoopLines(lifted)).toEqual([])
  expect(lifted).toEqual([
    OFF_LINE,
    NOT_ROUTED_OPUS,
    'Mode: chat, chosen per message; it applies once atelier is off.',
    ...others,
  ])

  // `/atelier off`, the pin on `auto`.
  isAtelierOn = false
  expect(answerOf(await $.command.run(route())).lines).toEqual([
    NOT_ROUTED_OPUS,
    'Mode: chat (main loop at low effort), chosen per message.',
    ...off.slice(2),
  ])
})

// A mod beside effort-router that reads atelier's value as effort-router does,
// and says whether its read was answered or rejected: what the seed of the
// test below does to a plugin's own `$.state.get`.
const READER: Plugin = {
  name: 'reader',
  register(on) {
    on('command.run', { command: 'read-atelier' }, async $ => {
      try {
        await $.state.get({ plugin: 'atelier', key: 'enabled' } as const)

        return { text: 'answered' }
      } catch {
        return { text: 'rejected' }
      }
    })
  },
}

const readAtelier = { command: 'read-atelier' } as never

test(
  "a read of atelier's value that is refused: the router is on as where atelier is not installed",
  { plugins: [READER] },
  async ($, on) => {
    const asked: string[] = []
    const sent: (TurnStepInput['effort'] | undefined)[] = []
    const reached: string[] = []
    let context: readonly string[] | undefined
    let refused = 0
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    // The read is refused, not answered: the mod's own `$.state.get` rejects.
    on('state.get', (_, e, next) => {
      if (isAtelierRead(e)) {
        refused += 1

        return { deny: 'refused' } as never
      }

      return next(e)
    })
    on('session.messages', () => ({ value: [] }))
    on('clock.now', () => ({ value: 1000 }))
    on('model.complete', (_, e) => {
      asked.push(e.prompt)

      return { value: { isAnswered: true, text: 'impl 0.9', usage: USAGE } }
    })
    on('prompt.submit', (_, e) => {
      context = e.context

      return { text: e.text, context: e.context }
    })
    on('turn.step', async function* (_, e) {
      sent.push(e.effort)

      return ANSWER
    })
    // Stands for the engine, which offers every type.
    on('agent.offer', (_, e) => {
      reached.push(e.agent)

      return { isOffered: true }
    })

    // Whether the value was asked for, and so refused, since the last check: a
    // surface that never read it would pass for a reason of its own.
    const wasRefused = () => {
      const count = refused
      refused = 0

      return count > 0
    }

    // The seed does what it stands for: a plugin's read of the value rejects, so
    // what follows holds only with a mod that takes a failed read as atelier not on.
    expect((await $.command.run(readAtelier)).text).toBe('rejected')
    expect(wasRefused()).toBe(true)

    // The implementer is on offer, in a listing and to resume one.
    expect(await $.agent.offer(OFFER)).toEqual({ isOffered: true })
    expect(await $.agent.offer({ ...OFFER, agentId: 'a1' })).toEqual({ isOffered: true })
    expect(reached).toEqual(['effort-router:implementer', 'effort-router:implementer'])
    expect(wasRefused()).toBe(true)

    // A typed message is classified, and an implementation gets the note.
    await $.command.run(route('chat'))
    await $.command.run(route('auto'))
    wasRefused()
    await $.prompt.submit(typed('refactor the parser into two modules'))
    expect(wasRefused()).toBe(true)
    expect(asked.length).toBe(1)
    expect(context?.[0]).toContain('effort-router:implementer')

    // The band draws the normal row.
    for (const surface of BAND_SURFACES) {
      const ui = await $.ui.mount({ ...BAND, surface })
      expect(await rowOf(ui)).toBe(
        ' EFFORT ROUTER  ● impl · high · classifier: impl 0.90 in 0 ms',
      )
      expect(await ui.find({ type: 'Text', text: /atelier/ })).toBeUndefined()
      expect(wasRefused()).toBe(true)
      await ui.unmount()
    }

    // The main loop goes out at the mode's effort.
    wasRefused()
    for await (const _ of $.turn.step({ ...STEP, effort: 'low' })) void _
    expect(sent).toEqual(['high'])
    expect(wasRefused()).toBe(true)

    // `/route` has no "Off:" line, reports as today, and is the model's to read.
    const shown = answerOf(await $.command.run(route()))
    expect(wasRefused()).toBe(true)
    expect(shown.lines[0]).toBe('Mode: impl (main loop at high effort), chosen per message.')
    expect(shown.lines.filter(line => line.startsWith('Off:'))).toEqual([])
    expect(shown.lines).toContain('Last message: classifier: impl 0.90 in 0 ms.')
    expect(mainLoopLines(shown.lines)).toEqual([
      'Main loop last ran on claude-fable-5-2 at high effort.',
    ])
    expect(shown.isForPersonOnly).toBe(false)

    // A pin is answered the same way.
    const pinned = answerOf(await $.command.run(route('chat')))
    expect(pinned.lines[0]).toBe('Mode: chat (main loop at low effort), pinned.')
    expect(pinned.isForPersonOnly).toBe(false)
  },
)

test('a pin set while atelier is on does not route the message that follows', async ($, on) => {
  let calls = 0
  const entered: { text: string; context?: readonly string[] }[] = []
  let written: string[] = []
  on('command.register', () => ({ value: { command: 'route' } }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('state.get', (_, e, next) =>
    isAtelierRead(e) ? { value: { value: true, version: 1 } } : next(e),
  )
  on('state.set', (_, e, next) => {
    written.push(e.key)

    return next(e)
  })
  on('session.messages', () => ({ value: [] }))
  on('clock.now', () => ({ value: 1000 }))
  on('model.complete', () => {
    calls += 1

    return { value: { isAnswered: true, text: 'impl 0.9', usage: USAGE } }
  })
  on('prompt.submit', (_, e) => {
    entered.push({ text: e.text, context: e.context })

    return { text: e.text, context: e.context }
  })

  // The pin and the mode are recorded: they apply once atelier is off.
  await $.command.run(route('impl'))
  expect(written).toEqual(['pin', 'mode'])

  // With atelier off, a message under a pin to impl gets the note with no
  // classifier call and is counted in `stats` and `last`: none of it here.
  written = []
  await $.prompt.submit(typed('add a retry to the fetch'))
  await $.prompt.submit(typed('vas-y'))

  expect(calls).toBe(0)
  expect(entered.map(prompt => prompt.text)).toEqual(['add a retry to the fetch', 'vas-y'])
  expect(entered.map(prompt => prompt.context)).toEqual([undefined, undefined])
  expect(
    written.filter(key => ['stats', 'last', 'mode', 'pin'].includes(key)),
  ).toEqual([])
})

// atelier as far as effort-router knows it: the mod that owns `enabled`, and
// writes it at `/atelier on` and `/atelier off`. Loaded beside effort-router,
// so the value is held and written as in a session, where answering the read
// could not show a row drawn again.
const ATELIER: Plugin = {
  name: 'atelier',
  register(on) {
    on('command.run', { command: 'atelier' }, async ($, e) => {
      await $.state.set({ plugin: 'atelier', key: 'enabled' } as const, e.args === 'on')

      return { text: '' }
    })
  },
}

// The person turning atelier on or off.
const atelier = (args: 'on' | 'off') => ({ command: 'atelier', args }) as never

test(
  'the band on screen is drawn again when atelier flips, and the offer follows',
  { plugins: [ATELIER] },
  async ($, on) => {
    on('command.register', () => ({ value: { command: 'route' } }))
    on('session.model', () => ({ value: 'claude-fable-5-2' }))
    // Stands for the engine, which offers every type.
    on('agent.offer', () => ({ isOffered: true }))

    for (const surface of BAND_SURFACES) {
      // One band, mounted once: each row below is the same instance drawn again.
      const ui = await $.ui.mount({ ...BAND, surface })
      expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · high')
      expect(await $.agent.offer(OFFER)).toEqual({ isOffered: true })

      await $.command.run(atelier('on'))
      expect(await rowOf(ui)).toBe(OFF_ROW)
      expect(await $.agent.offer(OFFER)).toEqual({ isOffered: false })

      await $.command.run(atelier('off'))
      expect(await rowOf(ui)).toBe(' EFFORT ROUTER  ● impl · high')
      expect(await $.agent.offer(OFFER)).toEqual({ isOffered: true })
      await ui.unmount()
    }
  },
)
