// The workflow editor's server, run as /atelier edit runs it: node --test mods/atelier/editor
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { DEFAULT_CONFIG, parseConfig, template } from '../hooks/config.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

let folder
let project
let globals
let child
let base
let port
let token

/** One request, with the Host and the token unless told otherwise. */
const ask = (method, path, { body, host = '127.0.0.1:' + port, withToken = true } = {}) =>
  new Promise((done, failed) => {
    const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    const sent = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Host: host,
          ...(withToken ? { 'X-Atelier-Token': token } : {}),
          ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }),
        },
      },
      response => {
        const chunks = []

        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let json

          try {
            json = JSON.parse(raw)
          } catch {
            json = undefined
          }

          done({ status: response.statusCode, headers: response.headers, text: raw, json })
        })
      },
    )

    sent.on('error', failed)
    sent.end(text)
  })

const exists = path =>
  access(path).then(
    () => true,
    () => false,
  )

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'atelier-editor-'))
  project = join(folder, 'proj')
  globals = join(folder, 'globals')
  await mkdir(project, { recursive: true })
  await mkdir(globals, { recursive: true })
  await writeFile(join(globals, 'mine.yml'), '# my own\nmax_rounds: 1\nteams: { reviewers: { model: sonnet } }\n')
  await writeFile(join(globals, 'default.yml'), 'orchestrator: { effort: high }\n')
  await writeFile(join(globals, 'broken.yml'), 'teams: [unclosed\n')
  // Not a config's name: left out of the list.
  await writeFile(join(globals, '-odd.yml'), 'max_rounds: 2\n')

  const init = template()
  // What atelier reads off this project: its tests, as a scan would find them.
  const told = parseConfig(init.replace('command: ""            # for example: npm test', 'command: "npm test"')).config

  child = spawn(process.execPath, [join(HERE, 'server.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
  child.stdin.end(JSON.stringify({ cwd: project, project: { path: join(project, '.atelier/atelier.yml'), init }, globals: { dir: globals, chosen: 'mine' }, told, version: '0.2.0' }))
  base = told

  const line = await new Promise((done, failed) => {
    let out = ''

    child.stdout.on('data', chunk => {
      out += chunk

      if (out.includes('\n')) {
        done(out.split('\n')[0])
      }
    })
    child.on('exit', code => failed(new Error('the server ended with ' + code + ': ' + out)))
  })
  const found = /^ATELIER_EDITOR http:\/\/127\.0\.0\.1:(\d+)\/\?t=([A-Za-z0-9_-]+)$/.exec(line)

  assert.ok(found, 'the first line says where it listens: ' + line)
  port = Number(found[1])
  token = found[2]
})

after(async () => {
  child?.kill('SIGTERM')
  await rm(folder, { recursive: true, force: true })
})

test('the state holds the project, not written yet, then the globals over what the project told', async () => {
  const { status, json, headers } = await ask('GET', '/api/state')

  assert.equal(status, 200)
  assert.equal(headers['cache-control'], 'no-store')
  assert.match(headers['content-type'], /^application\/json/)
  assert.equal(json.version, '0.2.0')
  assert.equal(json.cwd, project)
  assert.equal(json.globalsDir, globals)
  assert.equal(json.chosen, 'mine')
  assert.equal(json.inForce, 'global:mine')
  assert.deepEqual(json.defaults, DEFAULT_CONFIG)
  assert.deepEqual(
    json.configs.map(entry => entry.id),
    ['project', 'global:broken', 'global:default', 'global:mine'],
  )

  const [own, broken, , mine] = json.configs

  assert.equal(broken.broken, true)
  assert.deepEqual(broken.raw, {})
  assert.deepEqual(broken.effective, base)
  assert.match(broken.problems[0], /^not valid YAML/)

  assert.equal(own.exists, false)
  assert.equal(own.broken, false)
  assert.equal(own.hasComments, false)
  assert.equal(own.name, '.atelier/atelier.yml')
  assert.equal(own.path, join(project, '.atelier/atelier.yml'))
  assert.equal(own.raw.agent_timeout_minutes, 60)
  assert.equal(own.raw.lead.artifact, false)
  assert.deepEqual(own.effective, DEFAULT_CONFIG)
  assert.deepEqual(own.problems, [])

  assert.equal(mine.scope, 'global')
  assert.equal(mine.name, 'mine')
  assert.equal(mine.exists, true)
  assert.equal(mine.hasComments, true)
  assert.deepEqual(mine.raw, { max_rounds: 1, teams: { reviewers: { model: 'sonnet' } } })
  assert.equal(mine.effective.maxRounds, 1)
  // Read over what the project told: its tests are still there.
  assert.equal(mine.effective.test.command, 'npm test')
  assert.equal(mine.effective.teams.find(team => team.name === 'reviewers').model, 'sonnet')
  assert.match(mine.text, /^# Written by the atelier workflow editor \(\/atelier edit\)\.\n/)
  assert.ok(mine.text.endsWith('max_rounds: 1\nteams:\n  reviewers:\n    model: sonnet\n'))
})

test('the API answers only to this machine\'s page, with its token', async () => {
  assert.equal((await ask('GET', '/api/state', { withToken: false })).status, 403)
  assert.equal((await ask('GET', '/api/state', { host: 'attacker.example:' + port })).status, 403)
  assert.equal((await ask('GET', '/api/state', { host: 'localhost:' + port })).status, 200)
  assert.equal((await ask('PUT', '/api/config', { body: { id: 'global:x', raw: {} }, withToken: false })).status, 403)
  assert.equal(await exists(join(globals, 'x.yml')), false)
  assert.equal((await ask('POST', '/api/ping', { body: {} })).json.ok, true)
  assert.equal((await ask('POST', '/api/preview', { body: 'x'.repeat(1024 * 1024 + 10) })).status, 413)
})

test('a preview reads raw as a run would, and writes nothing', async () => {
  const { status, json } = await ask('POST', '/api/preview', {
    body: { id: 'global:draft', raw: { teams: { docs: { stage: 'build', min: 3, max: 1, prompt: 'Write docs.' } }, lead: { artifact: 'yes' } } },
  })

  assert.equal(status, 200)
  assert.ok(json.problems.includes('teams.docs.min is over its max'), json.problems.join('; '))
  assert.ok(json.problems.includes('lead.artifact must be true or false'))
  assert.equal(json.effective.test.command, 'npm test')
  assert.equal(json.effective.leadArtifact, false)
  assert.equal(await exists(join(globals, 'draft.yml')), false)

  // Nothing set is the base itself.
  assert.deepEqual((await ask('POST', '/api/preview', { body: { id: 'global:draft', raw: {} } })).json.effective, base)
  assert.deepEqual((await ask('POST', '/api/preview', { body: { id: 'project', raw: {} } })).json.effective, DEFAULT_CONFIG)
})

test('each config comes with what atelier writes around the person\'s part of each prompt', async () => {
  for (const entry of (await ask('GET', '/api/state')).json.configs) {
    assert.equal(typeof entry.prompts?.lead?.before, 'string', entry.id)
  }

  const raw = { lead: { prompt: 'Keep it small.' }, teams: { docs: { stage: 'build', description: 'Write the docs.', prompt: 'Write docs.', paths: ['docs/**'] } } }
  const { json } = await ask('POST', '/api/preview', { body: { id: 'project', raw } })
  const { lead, stages, teams } = json.prompts

  assert.match(lead.before, /^atelier is on\./)
  assert.ok(lead.before.endsWith('\n\nFrom this project\'s atelier.yml:\n'))
  assert.equal(lead.after, '')
  assert.equal(lead.without + '\n\nFrom this project\'s atelier.yml:\n', lead.before)
  assert.deepEqual(Object.keys(stages), ['build'])
  assert.match(stages.build.before, /^You are the orchestrator of the build stage/)
  assert.deepEqual(Object.keys(teams), ['critics', 'implementers', 'testers', 'reviewers', 'docs'])
  assert.match(teams.implementers.before, /^You are an implementer/)
  assert.match(teams.docs.before, /^You are one of the docs, a team of a software factory run\. Write the docs\./)
  assert.match(teams.docs.after, /^\n\nIf the contract is ambiguous/)
  // A team atelier refuses as it stands has none.
  assert.equal((await ask('POST', '/api/preview', { body: { id: 'project', raw: { teams: { docs: { stage: 'build' } } } } })).json.prompts.teams.docs, undefined)
})

test('a save writes the file, which reads back as the editor showed it', async () => {
  const raw = { max_rounds: 5, lead: { artifact: true }, teams: { implementers: { max: 3 } } }
  const saved = await ask('PUT', '/api/config', { body: { id: 'project', raw } })
  const path = join(project, '.atelier/atelier.yml')

  assert.equal(saved.status, 200)
  assert.equal(saved.json.ok, true)
  assert.equal(saved.json.path, path)

  const written = await readFile(path, 'utf8')

  assert.equal(written, saved.json.text)
  assert.deepEqual(parseConfig(written).config, saved.json.effective)
  assert.equal(saved.json.effective.leadArtifact, true)
  assert.equal(saved.json.effective.teams.find(team => team.name === 'implementers').max, 3)
  // No temp file is left beside it.
  assert.deepEqual(await readdir(join(project, '.atelier')), ['atelier.yml'])

  const state = (await ask('GET', '/api/state')).json

  assert.equal(state.inForce, 'project')
  assert.equal(state.configs[0].exists, true)
  assert.deepEqual(state.configs[0].raw, raw)

  // A global config that is not there yet is made, with what was set alone.
  const made = await ask('PUT', '/api/config', { body: { id: 'global:new.one', raw: { teams: { testers: { effort: 'low' } } } } })

  assert.equal(made.status, 200)
  assert.deepEqual(parseConfig(await readFile(join(globals, 'new.one.yml'), 'utf8'), base).config, made.json.effective)
  assert.equal(made.json.effective.test.command, 'npm test')
  assert.deepEqual(
    (await ask('GET', '/api/state')).json.configs.map(entry => entry.id),
    ['project', 'global:broken', 'global:default', 'global:mine', 'global:new.one'],
  )
})

test('a save goes nowhere but the project\'s file and the globals folder', async () => {
  for (const id of ['global:../escape', 'global:a/b', 'global:..', 'global:', 'other', 'global:.hidden']) {
    const refused = await ask('PUT', '/api/config', { body: { id, raw: {} } })

    assert.equal(refused.status, 400, id)
    assert.equal(typeof refused.json.error, 'string')
  }

  assert.equal((await ask('PUT', '/api/config', { body: { id: 'global:ok', raw: ['a'] } })).status, 400)
  assert.equal((await ask('PUT', '/api/config', { body: '{not json' })).status, 400)
  assert.equal(await exists(join(folder, 'escape.yml')), false)
  assert.equal(await exists(join(globals, 'ok.yml')), false)
})

test('the page is served from editor/ and nothing else is', async () => {
  const page = await ask('GET', '/')

  if (await exists(join(HERE, 'index.html'))) {
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'], /^text\/html/)
    assert.equal(page.headers['cache-control'], 'no-store')
  } else {
    assert.equal(page.status, 404)
  }

  if (await exists(join(HERE, 'app.js'))) {
    assert.match((await ask('GET', '/app.js')).headers['content-type'], /^text\/javascript/)
  }

  const vendored = (await readdir(join(HERE, 'vendor')).catch(() => [])).find(name => name.endsWith('.mjs') || name.endsWith('.js'))

  if (vendored !== undefined) {
    assert.match((await ask('GET', '/vendor/' + vendored)).headers['content-type'], /^text\/javascript/)
  }

  for (const path of ['/../server.mjs', '/%2e%2e/server.mjs', '/vendor/..%2fserver.mjs', '/server.mjs', '/server.test.mjs', '/vendor/../../hooks/config.ts']) {
    assert.equal((await ask('GET', path)).status, 404, path)
  }

  // A static file is no way around the Host check either.
  assert.equal((await ask('GET', '/', { host: 'attacker.example' })).status, 403)
})

test('the worktree keys are shown as the file sets them, and saved so that they read back', async () => {
  const state = (await ask('GET', '/api/state')).json

  // What the editor shows of them where nothing sets them: the defaults.
  assert.deepEqual(state.defaults.worktree, DEFAULT_CONFIG.worktree)
  assert.deepEqual(state.configs.find(entry => entry.id === 'global:mine').effective.worktree, DEFAULT_CONFIG.worktree)

  const worktree = {
    enabled: false,
    dir: '../trees',
    branch: 'feature/{name}',
    create: 'wt switch --create "$ATELIER_BRANCH" --base "$ATELIER_BASE" --no-cd --yes',
    setup: 'npm ci',
    teardown: 'rm -rf node_modules',
    timeout_seconds: 300,
    ignore: ['*.log', 'coverage/'],
  }
  const saved = await ask('PUT', '/api/config', { body: { id: 'global:trees', raw: { worktree } } })

  assert.equal(saved.status, 200)
  assert.deepEqual(saved.json.problems ?? [], [])
  assert.deepEqual(saved.json.effective.worktree, { enabled: false, dir: '../trees', branch: 'feature/{name}', create: worktree.create, setup: 'npm ci', teardown: 'rm -rf node_modules', timeoutSeconds: 300, ignore: ['*.log', 'coverage/'] })

  const written = await readFile(join(globals, 'trees.yml'), 'utf8')

  assert.deepEqual(parseConfig(written, base).config.worktree, saved.json.effective.worktree)
  assert.deepEqual((await ask('GET', '/api/state')).json.configs.find(entry => entry.id === 'global:trees').raw, { worktree })
})

test('max_runs is shown as the file sets it, and saved so that it reads back', async () => {
  const state = (await ask('GET', '/api/state')).json

  assert.equal(state.defaults.maxRuns, 3)
  assert.equal(state.configs.find(entry => entry.id === 'global:mine').effective.maxRuns, 3)

  const saved = await ask('PUT', '/api/config', { body: { id: 'global:runs', raw: { max_runs: 5 } } })

  assert.equal(saved.status, 200)
  assert.deepEqual(saved.json.problems ?? [], [])
  assert.equal(saved.json.effective.maxRuns, 5)
  assert.equal(parseConfig(await readFile(join(globals, 'runs.yml'), 'utf8'), base).config.maxRuns, 5)
})
