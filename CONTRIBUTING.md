# Contributing

Each folder under `mods/` is one mod: a Claude Code plugin with a hooks
module. This page is about running a mod from a clone and adding a new one.

## Working on a mod from a clone

To run a mod from a clone of this repository instead of its published copy,
load its folder for one session; the session reloads the mod each time one of
its files is saved:

```sh
claude --plugin-dir mods/effort-router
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
claude plugin validate mods/<name>   # what the engine will accept or refuse
claude plugin test mods/<name>       # the mod's *.test.ts
```

Then give the mod its row in the table under [Mods](README.md#mods), and a
`README.md` of its own in its folder with the same headings as the others
(Install, How it works, Commands, What it shows, Options), leaving out any that
do not apply. A diagram goes in the mod's `assets/` folder: the row shows it,
and so does the mod's own page. A new mod also gets an entry in
`.claude-plugin/marketplace.json`, with its `name`, its `source`
(`./mods/<name>`) and the `description` of its `plugin.json`, so it can be
installed from the marketplace.

Once pushed, the mod installs by its name like the others. A change to a mod
already published reaches its installed copies through `claude plugin update`:
raise `version` in its `plugin.json` with the change.

`.claude-plugin/types/` inside a mod is written by Claude Code and ignored by
git.
