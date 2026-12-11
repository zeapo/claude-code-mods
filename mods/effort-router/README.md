# effort-router

effort-router sets the effort level of your Claude Code session for each message you send. A question runs at low effort, design work at xhigh, and implementation at high. The model of your session never changes, so its prompt cache is kept.

For an implementation message it also asks the main model to hand the code change to a second agent, the implementer, which runs on another model (opus by default). The main model writes the brief and reads the report, and the implementer reads and edits the code. The main conversation is sent again in full on every request, so keeping the code out of it costs less.

![How effort-router routes a message](assets/router.svg)

## Install

Type this at the prompt of a Claude Code session, then start a new session:

```
/plugin install effort-router --marketplace zeapo/claude-code-mods
```

To update it later, run `claude plugin update effort-router` and start a new session.

It only routes a session whose model matches `main_model` (`fable` by default). On any other model it does nothing, and the row above the prompt says so. Set `main_model` to an empty value to route every model.

## The three modes

| Mode | For | Effort of the main loop |
| --- | --- | --- |
| `chat` | Questions, explanations, small talk | low |
| `design` | Working out what to build before any code changes: comparing approaches, writing or reviewing a plan or a spec | xhigh |
| `impl` | Changing code or files | high, and the change goes to the implementer |

A new session starts in `impl`.

## How a message gets its mode

For each message, in this order:

1. A slash command, a notification or an empty prompt is left alone, and the mode does not change.
2. If you pinned a mode with `/route`, that mode is used.
3. If the mode is `impl` and the message is only an approval (`ok`, `go ahead`, `vas-y`), it stays `impl`.
4. Otherwise a small model (haiku) reads your message, the end of the assistant's last answer and the current mode. It answers with a mode and a confidence, usually within a few seconds. At 0.6 or more, the mode becomes its answer. Below 0.6, after 6 seconds without an answer, or on an error, the mode stays as it was.

Steps 2 and 3 make no model call.

The mode only changes the effort of the main loop. Subagents keep their own model and effort. If you raised the effort past high yourself (`/effort xhigh`, ultrathink), it is left as you set it.

## Implementation and the implementer

In `impl`, with `delegate` on, your message carries a note for the main model. It asks the model to:

- brief the `effort-router:implementer` agent with the goal, what done looks like, the constraints and how to verify, without opening the code itself;
- go by the implementer's report, and look at the diff only where the report leaves a doubt;
- send a correction or a follow-up back to the same implementer, which still has the code it read;
- make an edit of a line or two itself when the code is already in the conversation.

The implementer runs on `sub_model` at `impl_sub_effort` (opus at high effort by default), and the main model can ask for another effort on a call. With `delegate` off, only the effort changes.

## Commands

| Command | What it does |
| --- | --- |
| `/route` | Shows the mode, how the last message was routed, the classifier's timings and the settings |
| `/route chat`, `/route design`, `/route impl` | Pins a mode |
| `/route auto` | Goes back to choosing the mode per message |

## The row above the prompt

One row shows the mode, the model and effort of the main loop's last request, and how the last message was routed:

```
 EFFORT ROUTER  ● chat · fable-5-2 · low · classifier: chat 0.92 in 1840 ms
 EFFORT ROUTER  ● design · fable-5-2 · xhigh · pinned
 EFFORT ROUTER  ● impl · fable-5-2 · high · classifier unsure: chat 0.55 < 0.6, kept impl
 EFFORT ROUTER  ● impl · fable-5-2 · high · classifier timed out (6000 ms), kept impl
 EFFORT ROUTER  not routed · opus-5-5 · only models matching "fable"
```

When the classifier was unsure or too slow, the mode was kept and that part of the row is in the warning colour. Before the main loop has sent a request in a mode, the row shows the effort that mode asks for. The last row is a session on a model that is not routed. With `verbose` off, the row stops after the effort.

## With atelier

effort-router sees by itself when [atelier](../atelier) is on in the session (`/atelier on`) and turns itself off for as long as it is. Nothing to set, and atelier does not need to be installed for effort-router to work.

While it is off there is no classifier call and no note, the main loop keeps the effort you set, and the `effort-router:implementer` agent is withdrawn from the model. The row says so, muted, and `/route` starts with the same explanation, in a report shown to you only and not sent to the model; `/route chat` and the others still record a pin, which applies afterwards:

```
 EFFORT ROUTER  off · atelier is on
```

After `/atelier off` it works again by itself, with the mode, pin and records it had.

## Options

Change them in `/config`; a change reloads the mod. They are stored in `~/.claude/settings.json` under `pluginConfigs["effort-router"].options`.

| Option | Default | Meaning |
| --- | --- | --- |
| `main_model` | `fable` | Only a session whose model id contains this text is routed. Empty routes every model. The mod never changes the session's model |
| `sub_model` | `opus` | Model of the implementer agent. Other subagents keep their own |
| `chat_main_effort` | `low` | Effort of the main loop in `chat` |
| `design_main_effort` | `xhigh` | Effort of the main loop in `design` |
| `impl_main_effort` | `high` | Effort of the main loop in `impl` |
| `impl_sub_effort` | `high` | Default effort of the implementer |
| `classifier_model` | `haiku` | Model that picks the mode |
| `classifier_timeout_ms` | `6000` | How long the classifier may take before the mode is kept |
| `classifier_min_confidence` | `0.6` | Confidence, from 0 to 1, below which the classifier's answer is ignored. 0 accepts every answer |
| `delegate` | `true` | In `impl`, ask the main model to hand the change to the implementer. Off: only the effort changes |
| `verbose` | `true` | Show in the row how the last message was routed. `/route` reports it either way |

Efforts are `low`, `medium`, `high`, `xhigh` or `max`. Models are an alias (`haiku`, `sonnet`, `opus`) or a full id.
