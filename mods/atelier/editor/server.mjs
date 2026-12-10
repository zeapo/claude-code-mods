// The atelier workflow editor's server: it serves the page beside it and reads
// and writes the YAML configs, with the mod's own parseConfig, so that the page
// and a run never read a config differently. Started by /atelier edit, which
// writes one JSON document to its standard input (see the start document in
// hooks/register.tsx). Node 22.18 or later, no dependency.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const GLOBAL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MOST_BODY = 1024 * 1024
const IDLE_MS = 10 * 60 * 1000

/** Says why it cannot start, on the line /atelier edit reads, and ends. */
const fail = line => {
  process.stdout.write('ATELIER_EDITOR_ERROR ' + line.replace(/\s+/g, ' ').trim() + '\n', () => process.exit(1))
}

let configModule
let yaml

try {
  // config.ts is read with its types stripped, which Node does from 22.18.
  configModule = await import('../hooks/config.ts')
  yaml = await import('../hooks/vendor/js-yaml.mjs')
} catch {
  fail('the editor needs Node 22.18 or later (this is ' + process.version + ')')
}

/**
 * What atelier writes around the person's part of each prompt, from the mod's
 * own prompts.ts, so that the page shows the prompts a run composes. It
 * imports its siblings without an extension, as the engine resolves them and
 * Node does not: a resolve hook adds .ts to such an import, from the mod's
 * hooks folder alone. Null when they cannot be loaded: the editor still
 * starts, and the page shows the person's part alone.
 */
const loadPrompts = async () => {
  try {
    const { registerHooks } = await import('node:module')
    const hooks = new URL('../hooks/', import.meta.url).href

    registerHooks({
      resolve: (specifier, context, next) =>
        context.parentURL?.startsWith(hooks) && /^\.\.?\//.test(specifier) && extname(specifier) === '' ? next(specifier + '.ts', context) : next(specifier, context),
    })

    const { promptsAround } = await import('../hooks/prompts.ts')

    return typeof promptsAround === 'function' ? promptsAround : null
  } catch {
    return null
  }
}

if (configModule !== undefined && yaml !== undefined) {
  const { DEFAULT_CONFIG, parseConfig } = configModule
  const { dump, load } = yaml
  const promptsAround = await loadPrompts()

  /** The prompts a run composes from config, around the person's parts; null when they cannot be had. */
  const promptsOf = config => {
    try {
      return promptsAround === null ? null : promptsAround(config)
    } catch {
      return null
    }
  }

  const isFields = value => typeof value === 'object' && value !== null && !Array.isArray(value)

  /** The start document, from standard input. */
  const readStart = async () => {
    let text = ''

    for await (const chunk of process.stdin) {
      text += chunk
    }

    const start = JSON.parse(text)
    const isText = value => typeof value === 'string'

    if (
      !isFields(start) ||
      !isText(start.cwd) ||
      !isFields(start.project) ||
      !isText(start.project.path) ||
      !start.project.path.startsWith('/') ||
      !isText(start.project.init) ||
      !isFields(start.globals) ||
      !(start.globals.dir === null || (isText(start.globals.dir) && start.globals.dir.startsWith('/'))) ||
      !isText(start.globals.chosen) ||
      !isFields(start.told) ||
      !isText(start.version)
    ) {
      throw new Error('the start document on standard input is missing a field')
    }

    return start
  }

  let start

  try {
    start = await readStart()
  } catch (error) {
    fail(error instanceof SyntaxError ? 'the start document on standard input is not valid JSON' : error.message)
  }

  if (start !== undefined) {
    const told = start.told
    const globalsDir = start.globals.dir
    const token = randomBytes(24).toString('base64url')

    /** The YAML a save writes for raw: what wrote it, then raw in its own order. */
    const textOf = (raw, scope) =>
      [
        '# Written by the atelier workflow editor (/atelier edit).',
        ...(scope === 'project'
          ? ['# A key left out keeps its default.']
          : ['# Laid over what atelier reads off a project with no .atelier/atelier.yml:', '# a key left out is left as the project has it.']),
        ...(Object.keys(raw).length === 0 ? [] : ['', dump(raw, { lineWidth: -1, noRefs: true }).trimEnd()]),
        '',
      ].join('\n')

    /** What a run reads off raw: parseConfig of its YAML over the base. Nothing set is the base itself. */
    const readRaw = (raw, base) => parseConfig(Object.keys(raw).length === 0 ? '' : dump(raw, { lineWidth: -1, noRefs: true }), base)

    /**
     * Whether a line of the file is or ends with a YAML comment, as far as a
     * simple look can tell: a # at its start, or after a space outside quotes.
     */
    const hasComments = text =>
      text.split('\n').some(line => {
        if (line.trimStart().startsWith('#')) {
          return true
        }

        let quote = ''

        for (let index = 0; index < line.length; index += 1) {
          const char = line[index]
          const before = index === 0 ? ' ' : line[index - 1]

          if (quote !== '') {
            if (char === '\\' && quote === '"') {
              index += 1
            } else if (char === quote) {
              quote = ''
            }
          } else if ((char === '"' || char === "'") && /[\s:[{,-]/.test(before)) {
            quote = char
          } else if (char === '#' && /\s/.test(before)) {
            return true
          }
        }

        return false
      })

    /** Where a config id leads; a string for a bad one. */
    const targetOf = (id, isWriting) => {
      if (id === 'project') {
        return { id, scope: 'project', name: '.atelier/atelier.yml', path: start.project.path, base: DEFAULT_CONFIG }
      }

      if (typeof id !== 'string' || !id.startsWith('global:') || !GLOBAL_NAME.test(id.slice('global:'.length))) {
        return 'a config id is "project" or "global:<name>", the name letters, digits, ".", "-" and "_"'
      }

      if (globalsDir === null && isWriting) {
        return 'no home folder is known here, so there is nowhere to keep a global config'
      }

      const name = id.slice('global:'.length)

      return { id, scope: 'global', name, path: globalsDir === null ? '' : join(globalsDir, name + '.yml'), base: told }
    }

    const readText = async path => {
      try {
        return await readFile(path, 'utf8')
      } catch (error) {
        if (error.code === 'ENOENT') {
          return null
        }

        throw error
      }
    }

    /** One config as the page gets it, read afresh off its file. */
    const entryOf = async target => {
      const text = await readText(target.path)
      let raw = {}
      let isBroken = false

      if (text === null) {
        let init = null

        try {
          init = target.scope === 'project' ? load(start.project.init) : null
        } catch {
          init = null
        }

        raw = isFields(init) ? init : {}
      } else {
        try {
          const loaded = load(text)

          if (isFields(loaded)) {
            raw = loaded
          } else if (loaded !== null && loaded !== undefined) {
            isBroken = true
          }
        } catch {
          isBroken = true
        }
      }

      const read = isBroken ? parseConfig(text, target.base) : readRaw(raw, target.base)

      return {
        id: target.id,
        scope: target.scope,
        name: target.name,
        path: target.path,
        exists: text !== null,
        broken: isBroken,
        hasComments: text !== null && hasComments(text),
        raw,
        effective: read.config,
        problems: read.problems,
        prompts: promptsOf(read.config),
        text: textOf(raw, target.scope),
      }
    }

    const globalNames = async () => {
      if (globalsDir === null) {
        return []
      }

      try {
        return (await readdir(globalsDir, { withFileTypes: true }))
          .filter(entry => entry.isFile() && entry.name.endsWith('.yml') && GLOBAL_NAME.test(entry.name.slice(0, -4)))
          .map(entry => entry.name.slice(0, -4))
          .sort()
      } catch {
        return []
      }
    }

    const state = async () => {
      const names = await globalNames()
      const configs = await Promise.all([targetOf('project', false), ...names.map(name => targetOf('global:' + name, false))].map(entryOf))
      const inForce = configs[0]?.exists ? 'project' : names.includes(start.globals.chosen) ? 'global:' + start.globals.chosen : 'none'

      return {
        version: start.version,
        cwd: start.cwd,
        globalsDir,
        chosen: start.globals.chosen,
        inForce,
        defaults: DEFAULT_CONFIG,
        configs,
      }
    }

    /** Writes beside the file, then renames over it: a reader never sees half of it. */
    const writeAtomic = async (path, text) => {
      await mkdir(dirname(path), { recursive: true })

      const temp = join(dirname(path), '.' + randomBytes(6).toString('hex') + '.' + process.pid + '.tmp')

      try {
        await writeFile(temp, text, 'utf8')
        await rename(temp, path)
      } catch (error) {
        await unlink(temp).catch(() => undefined)
        throw error
      }
    }

    class Refusal extends Error {
      constructor(status, message) {
        super(message)
        this.status = status
      }
    }

    const readBody = request =>
      new Promise((done, failed) => {
        const chunks = []
        let size = 0

        request.on('data', chunk => {
          size += chunk.length

          if (size > MOST_BODY) {
            // The rest is read and dropped, so that the answer reaches the page.
            failed(new Refusal(413, 'the body is over 1 MiB'))
            request.removeAllListeners('data')
            request.resume()

            return
          }

          chunks.push(chunk)
        })
        request.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')

          try {
            done(text.trim() === '' ? {} : JSON.parse(text))
          } catch {
            failed(new Refusal(400, 'the body is not valid JSON'))
          }
        })
        request.on('error', failed)
      })

    /** The id and raw of a body; a refusal for a bad one. */
    const askOf = (body, isWriting) => {
      const target = isFields(body) ? targetOf(body.id, isWriting) : 'the body must be a JSON object'

      if (typeof target === 'string') {
        throw new Refusal(400, target)
      }

      if (!isFields(body.raw)) {
        throw new Refusal(400, 'raw must be a mapping')
      }

      return { target, raw: body.raw }
    }

    const api = async (request, path) => {
      if (request.method === 'GET' && path === '/api/state') {
        return state()
      }

      if (request.method === 'POST' && path === '/api/ping') {
        await readBody(request)

        return { ok: true }
      }

      if (request.method === 'POST' && path === '/api/preview') {
        const { target, raw } = askOf(await readBody(request), false)
        const read = readRaw(raw, target.base)

        return { effective: read.config, problems: read.problems, prompts: promptsOf(read.config), text: textOf(raw, target.scope) }
      }

      if (request.method === 'PUT' && path === '/api/config') {
        const { target, raw } = askOf(await readBody(request), true)
        const text = textOf(raw, target.scope)
        const read = readRaw(raw, target.base)

        await writeAtomic(target.path, text)

        return { ok: true, path: target.path, effective: read.config, problems: read.problems, prompts: promptsOf(read.config), text }
      }

      throw new Refusal(404, 'no such call: ' + request.method + ' ' + path)
    }

    const TYPES = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.map': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.LICENSE': 'text/plain; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
    }

    /** The file of editor/ a static path names; null for anything else. */
    const staticFile = path => {
      const named = path === '/' ? 'index.html' : path === '/app.js' ? 'app.js' : path === '/app.css' ? 'app.css' : null

      if (named !== null) {
        return join(HERE, named)
      }

      const match = /^\/vendor\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(path)

      if (match === null) {
        return null
      }

      const vendor = resolve(HERE, 'vendor')
      const found = resolve(vendor, match[1])

      return found.startsWith(vendor + sep) ? found : null
    }

    const send = (response, status, type, body) => {
      response.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      })
      response.end(body)
    }

    const sendJson = (response, status, value) => send(response, status, 'application/json; charset=utf-8', JSON.stringify(value))

    const isToken = value => {
      if (typeof value !== 'string') {
        return false
      }

      const given = Buffer.from(value)
      const known = Buffer.from(token)

      return given.length === known.length && timingSafeEqual(given, known)
    }

    let port = 0
    let idle

    const stayUp = () => {
      clearTimeout(idle)
      idle = setTimeout(() => process.exit(0), IDLE_MS)
    }

    const server = createServer(async (request, response) => {
      stayUp()

      try {
        // Only this machine's page: a page served from another name that points here is refused.
        const host = request.headers.host

        if (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) {
          sendJson(response, 403, { error: 'this server answers to 127.0.0.1:' + port + ' alone' })

          return
        }

        let path

        try {
          path = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname)
        } catch {
          sendJson(response, 400, { error: 'the path is not valid' })

          return
        }

        if (path.startsWith('/api/')) {
          if (!isToken(request.headers['x-atelier-token'])) {
            sendJson(response, 403, { error: 'the token is missing or wrong' })

            return
          }

          sendJson(response, 200, await api(request, path))

          return
        }

        if (request.method !== 'GET' && request.method !== 'HEAD') {
          sendJson(response, 405, { error: 'only GET is served here' })

          return
        }

        const found = staticFile(path)
        const body = found === null ? null : await readFile(found).catch(() => null)

        if (found === null || body === null) {
          send(response, 404, 'text/plain; charset=utf-8', 'Not found')

          return
        }

        const extension = extname(found) === '' && found.endsWith('LICENSE') ? '.LICENSE' : extname(found)

        send(response, 200, TYPES[extension] ?? 'application/octet-stream', request.method === 'HEAD' ? undefined : body)
      } catch (error) {
        const status = error instanceof Refusal ? error.status : 500

        if (!response.headersSent) {
          sendJson(response, status, { error: String(error instanceof Error ? error.message : error).split('\n')[0] })
        }
      }
    })

    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.on(signal, () => process.exit(0))
    }

    server.on('error', error => fail('could not listen on 127.0.0.1: ' + error.message))
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port
      stayUp()
      process.stdout.write('ATELIER_EDITOR http://127.0.0.1:' + port + '/?t=' + token + '\n')
    })
  }
}
