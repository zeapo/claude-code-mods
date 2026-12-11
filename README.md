# claude-code-mods

Mods for Claude Code. A mod is a plugin that changes how Claude Code behaves or what it shows. Each one installs on its own.

## Mods

| Mod | What it does | |
| --- | --- | --- |
| [effort-router](mods/effort-router/README.md) | Sets the effort level for each message: low for a question, xhigh for design work, high for implementation. Implementation is handed to a second agent on another model. | <a href="mods/effort-router/README.md"><img src="mods/effort-router/assets/router.svg" alt="Diagram of effort-router" width="280"></a> |
| [atelier](mods/atelier/README.md) | Builds a spec in the background with a small team of agents. Some write the code, others write the tests, then the tests run and reviewers read the result. | <a href="mods/atelier/README.md"><img src="mods/atelier/assets/atelier.svg" alt="Diagram of atelier" width="280"></a> |

## Install

Type this at the prompt of a Claude Code session, with the name of the mod you want:

```
/plugin install effort-router --marketplace zeapo/claude-code-mods
```

Claude Code asks to add the marketplace, then where to enable the mod. Start a new session afterwards.

To update a mod later, run this and start a new session:

```sh
claude plugin update effort-router
```

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) explains how to run a mod from a clone and how to add one. Checks, versions and release tags go through the `justfile`; run `just` to list the recipes.

## License

[MIT](LICENSE)
