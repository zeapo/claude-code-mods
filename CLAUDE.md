# claude-code-mods

This repository holds Claude Code mods, one per folder under `mods/`. It is a
plugin marketplace: `.claude-plugin/marketplace.json` lists each mod, and a
mod is installed from it with `/plugin install <name> --marketplace
zeapo/claude-code-mods`.

- Write a new mod directly in `mods/<name>/`, not in the session's
  `~/.claude/dev-mods/` folder: a mod left there loads in that session only.
- Load the `plugin-authoring` skill before writing or debugging a mod.
- Checks, versions and release tags go through the `justfile`, for people and
  agents alike (`just` lists the recipes). Do not run the underlying
  `claude plugin validate`, `test` or `tag` commands by hand: if a step is
  missing, add a recipe for it.
- After a change, run `just check <name>`: it validates the mod and the
  marketplace, and runs the mod's tests, the plain node ones included.
  `just check` alone does it for every mod.
- Raise `version` in the mod's `plugin.json` with a change that installed
  copies should receive: `just bump <name>` (patch), or `just bump <name>
  minor`, `major` or an exact version.
- Tag a release once its commit is merged and pushed to `main`: `just tag
  <name>` runs the checks, then creates and pushes `<name>--v<version>`.
  `just release` tags every mod whose version has no tag yet, and `just
  mods` shows which those are. Tags are cut from `main` only; the recipe
  refuses any other branch.
- Add a row for a new mod to the table in `README.md`, and give it a
  `README.md` of its own in its folder.
- Give a new mod an entry in `.claude-plugin/marketplace.json` (`source`
  `./mods/<name>`, the `description` of its `plugin.json`).
