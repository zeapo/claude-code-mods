/** One file of a run's changes, as git's unified diff tells it. */
export type FileChange = {
  path: string
  /** The name it had before, for a rename; else empty. */
  from: string
  status: 'added' | 'deleted' | 'renamed' | 'modified'
  added: number
  removed: number
  isBinary: boolean
  /** Its hunks, line by line, up to the limit. */
  lines: string[]
  /** The lines past the limit, which are not kept. */
  hidden: number
}

/** A file's changes on the board: whose file it is, and of which tasks. */
export type BoardChange = FileChange & { owner: string | null; taskIds: string[] }

export type Changes = {
  /** When the working tree was last compared with the run's start. */
  at: number
  /** The diff was longer than what is read of it: the last files are missing or partial. */
  isCut: boolean
  files: BoardChange[]
}

/** The path of a header line such as "+++ b/src/a.ts"; null for /dev/null. */
const named = (line: string): string | null => {
  const path = line.slice(4).replace(/\t.*$/, '')

  return path === '/dev/null' ? null : path.replace(/^[ab]\//, '').replace(/^"(.*)"$/, '$1')
}

/**
 * The files of a unified diff, as git diff prints it. Each keeps at most
 * lineLimit lines of its hunks: a board is to see what moved, and the
 * diff itself is on disk.
 */
export const parseDiff = (source: string, lineLimit = 800): FileChange[] => {
  const files: FileChange[] = []
  let file: FileChange | null = null
  let isInHunks = false

  for (const line of source.split('\n')) {
    const opening = /^diff --git a\/(.+) b\/(.+)$/.exec(line)

    if (opening !== null) {
      file = { path: opening[2] ?? '', from: '', status: 'modified', added: 0, removed: 0, isBinary: false, lines: [], hidden: 0 }
      files.push(file)
      isInHunks = false
    } else if (file === null) {
      continue
    } else if (isInHunks || line.startsWith('@@')) {
      isInHunks = true

      if (line.startsWith('+')) {
        file.added += 1
      } else if (line.startsWith('-')) {
        file.removed += 1
      }

      if (file.lines.length < lineLimit) {
        file.lines.push(line)
      } else {
        file.hidden += 1
      }
    } else if (line.startsWith('new file mode')) {
      file.status = 'added'
    } else if (line.startsWith('deleted file mode')) {
      file.status = 'deleted'
    } else if (line.startsWith('rename from ')) {
      file.status = 'renamed'
      file.from = line.slice('rename from '.length)
    } else if (line.startsWith('rename to ')) {
      file.path = line.slice('rename to '.length)
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      file.isBinary = true
    } else if (line.startsWith('--- ') && file.status === 'deleted') {
      // The two names of the opening line cannot be told apart where one holds " b/": these lines can.
      file.path = named(line) ?? file.path
    } else if (line.startsWith('+++ ')) {
      file.path = named(line) ?? file.path
    }
  }

  // The text ends on a line break: the empty line after it is no line of the last hunk.
  for (const one of files) {
    if (one.lines.at(-1) === '' && one.hidden === 0) {
      one.lines.pop()
    }
  }

  return files
}
