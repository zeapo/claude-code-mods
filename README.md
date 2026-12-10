<h1 align="center">claude-code-mods</h1>

<p align="center">
  <a href="https://github.com/zeapo/claude-code-mods"><img src="https://img.shields.io/github/stars/zeapo/claude-code-mods?style=flat&label=%E2%98%85&color=D97757" alt="GitHub stars" /></a>
  <img src="https://img.shields.io/badge/license-MIT-D97757?style=flat" alt="License: MIT" />
  <img src="https://img.shields.io/badge/Claude%20Code-plugin%20marketplace-D97757?style=flat" alt="A Claude Code plugin marketplace" />
</p>

<h2 align="center">Mods that change how Claude Code works.</h2>

<p align="center">
  A mod is a plugin with a hooks module: it changes how Claude Code behaves or what it shows. Open source. Each mod installs on its own, by its name, from this marketplace.
</p>

<h3 align="center"><a href="#install"><ins>Install a mod</ins></a> &nbsp;·&nbsp; <a href="#mods"><ins>Browse the mods →</ins></a></h3>

## Mods

<table>
<tr>
<td width="50%" valign="middle">

### effort-router

Sets the effort of the main loop for each message: low on discussion, xhigh on design, high on implementation, which it hands to an implementer agent on a second model. The main loop keeps one model throughout.

```
/plugin install effort-router --marketplace zeapo/claude-code-mods
```

[How it works](mods/effort-router/README.md#how-it-works) · [Options](mods/effort-router/README.md#options) · [Docs →](mods/effort-router/README.md)

</td>
<td width="50%">
  <a href="mods/effort-router/README.md"><img src="mods/effort-router/assets/router.svg" alt="Railway diagram of effort-router: a classifier sets a switch to the chat, design or impl line, each with its own effort, and the impl line hands the change to an implementer agent" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### atelier

Turns a session into a small software factory. You talk to a design lead; once you agree to a spec, a run takes it through build, tests and review in the background, each able to send it back to an earlier stage. One message brings you what it found.

```
/plugin install atelier --marketplace zeapo/claude-code-mods
```

[How it works](mods/atelier/README.md#how-it-works) · [Options](mods/atelier/README.md#options) · [Docs →](mods/atelier/README.md)

</td>
<td width="50%">
  <a href="mods/atelier/README.md"><img src="mods/atelier/assets/atelier.svg" alt="Floor plan of atelier in three rooms: the design room with the design lead, the build room with implementers and testers behind a glass partition, and the review room" width="100%" /></a>
</td>
</tr>
</table>

**Also in the mods:**

- **[Stacked worktrees](mods/atelier/README.md#worktrees-and-the-stack)** (atelier): each run works in a git worktree and branch of its own, stacked on the one before, ready for stacked pull requests.
- **[Teams that cannot talk](mods/atelier/README.md#how-it-works)** (atelier): implementers write the code and testers write the tests, at the same time, from the same spec.
- **[Workflow editor](mods/atelier/README.md#the-workflow-editor)** (atelier): `/atelier edit` opens your configs in a local page, as a graph of stages and teams.
- **[Live board](mods/atelier/README.md#what-it-shows)** (atelier): a page with each run's tasks, agents, changes and activity log.
- **[Your own pipeline](mods/atelier/README.md#options)** (atelier): the stages, teams, models and efforts are set in `.atelier/atelier.yml`.
- **[Pinned modes](mods/effort-router/README.md#commands)** (effort-router): `/route chat`, `/route design` or `/route impl` pins the mode, and `/route auto` goes back to choosing it per message.
- **[Routing you can see](mods/effort-router/README.md#what-it-shows)** (effort-router): a row above the prompt shows the mode, the model, the effort and how the last message was routed.

---

## Install

Each mod is installed on its own, by its name. Type this at the prompt of a
Claude Code session:

```
/plugin install effort-router --marketplace zeapo/claude-code-mods
```

Claude Code asks to add the `zeapo/claude-code-mods` marketplace, then for a
scope (where the mod is enabled). Then start a new session. Any mod listed
under [Mods](#mods) installs the same way, with its own name in place of
`effort-router`.

To update a mod, run this and start a new session:

```sh
claude plugin update effort-router
```

---

## Developing

Want to run a mod from a clone, or add one? See [CONTRIBUTING.md](CONTRIBUTING.md). Checks, versions and release tags go through the `justfile`: `just` lists the recipes.

## License

The mods are free and open source under the [MIT License](LICENSE).
