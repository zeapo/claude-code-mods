/**
 * Path globs as the project's YAML and a spec's tasks write them: ** crosses
 * directories, * and ? stay inside one, {a,b} is either. A match on a
 * directory covers what is under it, so "tests" and "tests/**" are one zone.
 */
export const globToRegExp = (glob: string): RegExp => {
  const text = glob.trim().replace(/^\.\//, '').replace(/\/+$/, '')
  let source = ''
  let depth = 0
  let i = 0

  while (i < text.length) {
    const char = text[i] ?? ''

    if (char === '*' && text[i + 1] === '*') {
      if (text[i + 2] === '/') {
        source += '(?:.*/)?'
        i += 3
      } else {
        source += '.*'
        i += 2
      }
    } else if (char === '*') {
      source += '[^/]*'
      i += 1
    } else if (char === '?') {
      source += '[^/]'
      i += 1
    } else if (char === '{') {
      source += '(?:'
      depth += 1
      i += 1
    } else if (char === '}' && depth > 0) {
      source += ')'
      depth -= 1
      i += 1
    } else if (char === ',' && depth > 0) {
      source += '|'
      i += 1
    } else {
      source += char.replace(/[.+^$()|[\]\\{}]/g, '\\$&')
      i += 1
    }
  }

  return new RegExp('^' + source + '(?:/.*)?$')
}

export const matchesAny = (path: string, globs: readonly string[]): boolean =>
  globs.some(glob => glob.trim() !== '' && globToRegExp(glob).test(path))

/** A path with its "." and ".." segments resolved, "/" between segments. */
export const normalize = (path: string): string => {
  const isAbsolute = path.startsWith('/')
  const kept: string[] = []

  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') {
      continue
    }

    if (part === '..' && kept.length > 0 && kept.at(-1) !== '..') {
      kept.pop()
    } else if (part !== '..' || !isAbsolute) {
      kept.push(part)
    }
  }

  return (isAbsolute ? '/' : '') + kept.join('/')
}

/** path as the project names it, from its root; null when it is outside. */
export const relativeTo = (root: string, path: string): string | null => {
  const base = normalize(root)
  const full = normalize(path.startsWith('/') ? path : base + '/' + path)

  if (full === base) {
    return ''
  }

  if (!full.startsWith(base + '/')) {
    return null
  }

  const relative = full.slice(base.length + 1)

  return relative.startsWith('..') ? null : relative
}

/** The paths one build team owns: its globs and the files its tasks name. */
export type Zone = { team: string; globs: readonly string[] }

/**
 * The team a path belongs to, or null for a path no team claims. Where
 * several claim it, the one declared last has it: testers come after
 * implementers, so a test beside the code is a test.
 */
export const ownerOf = (path: string, zones: readonly Zone[]): string | null =>
  zones.findLast(zone => matchesAny(path, zone.globs))?.team ?? null
