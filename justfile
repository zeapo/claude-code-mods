# Lifecycle of the mods: checks, versions and release tags.
# Run `just` for the list. Everything here runs from the repository root.

set shell := ["bash", "-euo", "pipefail", "-c"]

# List the recipes
default:
    @just --list --unsorted

# The mods, each with its version and whether that version is tagged
mods:
    #!/usr/bin/env bash
    set -euo pipefail
    git fetch -q --tags origin 2>/dev/null || true
    for name in $(just _each); do
      version=$(just _version "$name")
      if git rev-parse -q --verify "refs/tags/$name--v$version" >/dev/null; then state="tagged"; else state="not tagged"; fi
      printf '%-16s %-8s %s\n' "$name" "$version" "$state"
    done

# Validate one mod, or every mod, then the marketplace
validate mod="":
    #!/usr/bin/env bash
    set -euo pipefail
    for name in $(just _each "{{mod}}"); do
      echo "== validate $name"
      claude plugin validate "mods/$name"
    done
    echo "== validate the marketplace"
    claude plugin validate .

# Run the tests of one mod, or of every mod
test mod="":
    #!/usr/bin/env bash
    set -euo pipefail
    for name in $(just _each "{{mod}}"); do
      echo "== test $name"
      claude plugin test "mods/$name"
      # Tests the plugin runner does not take: plain node ones.
      files=$(cd "mods/$name" && find . -name '*.test.mjs' -not -path './node_modules/*' -not -path './.claude-plugin/*' | sort)
      if [[ -n "$files" ]]; then
        echo "== node tests of $name"
        (cd "mods/$name" && node --test $files)
      fi
    done

# Validate and test: what a change must pass before it is committed
check mod="": (validate mod) (test mod)

# Raise a mod's version: patch, minor, major, or an exact one such as 1.2.3
bump mod level="patch":
    #!/usr/bin/env bash
    set -euo pipefail
    just _each "{{mod}}" >/dev/null
    file="mods/{{mod}}/.claude-plugin/plugin.json"
    old=$(just _version "{{mod}}")
    IFS=. read -r major minor patch <<<"$old"
    case "{{level}}" in
      patch) new="$major.$minor.$((patch + 1))" ;;
      minor) new="$major.$((minor + 1)).0" ;;
      major) new="$((major + 1)).0.0" ;;
      [0-9]*.[0-9]*.[0-9]*) new="{{level}}" ;;
      *) echo "level is patch, minor, major or a version such as 1.2.3" >&2; exit 1 ;;
    esac
    OLD="$old" NEW="$new" perl -pi -e 'if (!$done && s/("version":\s*")\Q$ENV{OLD}\E"/$1$ENV{NEW}"/) { $done = 1 }' "$file"
    [[ "$(just _version "{{mod}}")" == "$new" ]] || { echo "could not write the version in $file" >&2; exit 1; }
    echo "{{mod}}: $old -> $new"

# Show the tag a mod's release would get, without creating it
tag-dry mod:
    @just _each "{{mod}}" >/dev/null
    claude plugin tag "mods/{{mod}}" --dry-run

# Tag a mod's release at its current version and push the tag: from main, once merged, after its checks
tag mod: _on-main (check mod)
    claude plugin tag "mods/{{mod}}" --push

# Tag and push every mod whose current version has no tag yet
release:
    #!/usr/bin/env bash
    set -euo pipefail
    just _on-main
    git fetch -q --tags origin
    left=()
    for name in $(just _each); do
      git rev-parse -q --verify "refs/tags/$name--v$(just _version "$name")" >/dev/null || left+=("$name")
    done
    if (( ${#left[@]} == 0 )); then echo "every mod's version is tagged"; exit 0; fi
    for name in "${left[@]}"; do just tag "$name"; done

# Start a session with a mod loaded from this clone
dev mod:
    @just _each "{{mod}}" >/dev/null
    claude --plugin-dir "mods/{{mod}}"

# The names of the mods: the one given, or all of them
_each mod="":
    #!/usr/bin/env bash
    set -euo pipefail
    if [[ -z "{{mod}}" ]]; then
      for dir in mods/*/; do [[ -f "$dir.claude-plugin/plugin.json" ]] && basename "$dir"; done
    elif [[ -f "mods/{{mod}}/.claude-plugin/plugin.json" ]]; then
      echo "{{mod}}"
    else
      echo "no mod named {{mod}} under mods/" >&2; exit 1
    fi

# The version in a mod's plugin.json
_version mod:
    @sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "mods/{{mod}}/.claude-plugin/plugin.json" | head -1

# A release is cut from what is merged: main, level with origin
_on-main:
    #!/usr/bin/env bash
    set -euo pipefail
    branch=$(git branch --show-current)
    [[ "$branch" == "main" ]] || { echo "releases are tagged from main, not from $branch" >&2; exit 1; }
    git fetch -q origin main
    [[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] || { echo "main and origin/main differ: pull or push first" >&2; exit 1; }
