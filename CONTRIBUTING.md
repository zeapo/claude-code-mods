# Contributing

Each folder under `mods/` is one mod: a Claude Code plugin with a hooks
module. This page is about running a mod from a clone and adding a new one.

## Working on a mod from a clone

To run a mod from a clone of this repository instead of its published copy,
load its folder for one session; the session reloads the mod each time one of
its files is saved:

```sh
just dev effort-router      # claude --plugin-dir mods/effort-router
```

To run it from the clone in every session, add the clone as the marketplace
and install the mod from it:

```sh
claude plugin marketplace add /path/to/the/clone
claude plugin install effort-router@claude-code-mods
```

The mod is then read from the clone itself, and `/reload-plugins` picks up an
edit.

## Adding a mod

Create `mods/<name>/` with `.claude-plugin/plugin.json`, `hooks/hooks.json` and
the hooks module, and run it from the clone as described under
[Working on a mod from a clone](#working-on-a-mod-from-a-clone).

```sh
just check <name>   # validates the mod and the marketplace, then runs its tests
```

Then give the mod its row in the table under [Mods](README.md#mods), and a
`README.md` of its own in its folder: what the mod does in a few plain
sentences, how to install it, its commands and its options. Keep it short, and
put long reference material in a `docs/` folder beside it, as atelier does. A
diagram goes in the mod's `assets/` folder. A new mod also gets an entry in
`.claude-plugin/marketplace.json`, with its `name`, its `source`
(`./mods/<name>`) and the `description` of its `plugin.json`, so it can be
installed from the marketplace.

Once pushed, the mod installs by its name like the others. A change to a mod
already published reaches its installed copies through `claude plugin update`:
raise `version` in its `plugin.json` with the change.

## Checks, versions and releases

Everything goes through the `justfile` at the root ([just](https://just.systems)
is the only tool to install beside Claude Code and Node). `just` alone lists
the recipes.

| Recipe | What it does |
| --- | --- |
| `just mods` | The mods, each with its version and whether that version is tagged |
| `just check [name]` | Validates the mod and the marketplace and runs the mod's tests; with no name, for every mod. `just validate` and `just test` do one half each |
| `just bump <name> [patch\|minor\|major\|1.2.3]` | Raises the version in the mod's `plugin.json`; `patch` when left out |
| `just tag-dry <name>` | Shows the tag a release would get, without creating it |
| `just tag <name>` | From `main`, level with `origin/main`: runs the checks, then creates and pushes `<name>--v<version>` |
| `just release` | Tags every mod whose current version has no tag yet |
| `just dev <name>` | Starts a session with the mod loaded from the clone |

A release goes: `just bump <name>` with the change, `just check <name>`,
commit, merge to `main`, then `just tag <name>` (or `just release`) from
`main`.

`.claude-plugin/types/` inside a mod is written by Claude Code and ignored by
git.
