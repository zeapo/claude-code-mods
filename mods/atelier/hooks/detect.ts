/**
 * What a project is written in, read off its manifests: for each toolchain
 * the command that runs its tests and where its code and its tests live.
 * /atelier init writes its config from this, and a project without a config
 * runs on it.
 */

export type Toolchain = {
  /** node, rust, python...: the toolchain's family. */
  kind: string
  /** The folder its manifest is in, from the project's root; empty for the root itself. */
  root: string
  /** The file it was recognised by. */
  manifest: string
  /** What a person reads: "TypeScript, vitest, pnpm". */
  label: string
  /** The name of its tester team where a project has several toolchains. */
  team: string
  /** Runs its tests from the project's root through sh -c; empty where none is known. */
  test: string
  /** The same for some test files, {paths} standing for them; empty where there is no such form. */
  taskTest: string
  /** The globs of its code and of its tests, from the project's root. */
  sources: string[]
  tests: string[]
  /** What its testers should know of the framework. */
  notes: string
}

/** What one family finds in a folder; its globs and its command are the folder's own. */
type Found = { label: string; test: string; taskTest?: string; sources: string[]; tests: string[]; tip?: string }

/** A folder of the project, as the scan saw it. */
type Probe = {
  has: (file: string) => boolean
  hasDir: (dir: string) => boolean
  read: (file: string) => string
  /** The names among these that are folders here, each as a glob of all it holds. */
  under: (dirs: readonly string[]) => string[]
  /** The folders right under this one. */
  children: () => string[]
  /** The files under this folder whose path from it matches. */
  find: (pattern: RegExp) => string[]
}

/** root: the folder a file makes a toolchain of this family's, when it is one of its manifests. */
type Family = { kind: string; root: (path: string) => string | null; find: (probe: Probe) => Found | null }

type Json = Record<string, unknown>

const fields = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {})

const parsed = (source: string): Json => {
  try {
    return fields(JSON.parse(source))
  } catch {
    return {}
  }
}

const folderOf = (path: string): string => path.split('/').slice(0, -1).join('/')

const depthOf = (folder: string): number => (folder === '' ? 0 : folder.split('/').length)

const quoted = (value: string): string => (/^[\w./@-]+$/.test(value) ? value : "'" + value.replace(/'/g, "'\\''") + "'")

const TEST_DIRS = ['tests', 'test', '__tests__', 'e2e', 'cypress']

const node = (probe: Probe): Found | null => {
  const manifest = parsed(probe.read('package.json'))
  const deps = { ...fields(manifest.dependencies), ...fields(manifest.devDependencies) }
  const script = String(fields(manifest.scripts).test ?? '')
  const hasScript = script !== '' && !script.includes('no test specified')
  const manager = probe.has('pnpm-lock.yaml') ? 'pnpm' : probe.has('yarn.lock') ? 'yarn' : probe.has('bun.lockb') || probe.has('bun.lock') ? 'bun' : 'npm'
  const run = { pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx', npm: 'npx' }[manager]
  const framework = ['vitest', 'jest', 'mocha', 'ava'].find(name => name in deps) ?? ('@playwright/test' in deps ? 'playwright' : '')
  const runners: Record<string, string | undefined> = { vitest: 'vitest run', jest: 'jest', mocha: 'mocha', ava: 'ava', playwright: 'playwright test' }
  const direct = runners[framework]
  // A bare vitest waits for changes where it finds a terminal: run it once instead.
  const isWatching = /\bvitest\b/.test(script) && !/\brun\b|--run\b/.test(script)
  const test =
    hasScript && !isWatching
      ? manager === 'bun' ? 'bun run test' : manager + ' test'
      : direct !== undefined
        ? run + ' ' + direct
        : manager === 'bun' ? 'bun test' : ''

  if (test === '') {
    // A package.json that only holds tooling is no toolchain to test.
    return null
  }

  const isTyped = 'typescript' in deps || probe.has('tsconfig.json')
  const sources = probe.under(['src', 'lib', 'app', 'pages', 'components', 'server', 'packages', 'apps'])

  return {
    label: [isTyped ? 'TypeScript' : 'JavaScript', framework, manager].filter(part => part !== '').join(', '),
    test,
    taskTest: direct !== undefined ? run + ' ' + direct + ' {paths}' : manager === 'bun' ? 'bun test {paths}' : '',
    sources: sources.length > 0 ? sources : ['**/*.{js,jsx,ts,tsx,mjs,cjs,vue,svelte}'],
    tests: [...probe.under(TEST_DIRS), '**/__tests__/**', '**/*.test.*', '**/*.spec.*'],
    tip: framework === '' ? '' : 'They are written with ' + framework + '.',
  }
}

const deno = (probe: Probe): Found => {
  const manifest = parsed(probe.read('deno.json') || probe.read('deno.jsonc'))
  const sources = probe.under(['src', 'lib'])

  return {
    label: 'Deno',
    test: 'test' in fields(manifest.tasks) ? 'deno task test' : 'deno test',
    taskTest: 'deno test {paths}',
    sources: sources.length > 0 ? sources : ['**/*.{ts,tsx,js,jsx}'],
    tests: [...probe.under(TEST_DIRS), '**/*_test.{ts,tsx,js,jsx}', '**/*.test.{ts,tsx,js,jsx}'],
    tip: 'They use Deno.test.',
  }
}

const rust = (probe: Probe): Found => {
  const sources = probe.under(['src', 'crates', 'examples', 'benches'])

  return {
    label: 'Rust, cargo',
    test: probe.has('.config/nextest.toml') ? 'cargo nextest run' : 'cargo test',
    sources: sources.length > 0 ? sources : ['src/**'],
    tests: ['tests/**', '**/tests/**'],
    tip: 'Write integration tests under tests/, through the crate\'s public API. The #[cfg(test)] modules inside the source files belong to the implementers: add none there.',
  }
}

const python = (probe: Probe): Found => {
  const declared = ['pyproject.toml', 'requirements.txt', 'requirements-dev.txt', 'setup.cfg', 'tox.ini', 'Pipfile'].map(probe.read).join('\n')
  const isPytest = /pytest/.test(declared) || probe.has('pytest.ini') || probe.has('conftest.py') || probe.has('tests/conftest.py')
  const through = probe.has('uv.lock') ? 'uv run ' : probe.has('poetry.lock') ? 'poetry run ' : probe.has('pdm.lock') ? 'pdm run ' : probe.has('Pipfile') ? 'pipenv run ' : ''
  const packages = probe.children().filter(dir => dir !== 'tests' && dir !== 'test' && probe.has(dir + '/__init__.py'))
  const sources = probe.hasDir('src') ? ['src/**'] : packages.map(dir => dir + '/**')

  return {
    label: ['Python', isPytest ? 'pytest' : probe.has('manage.py') ? 'Django' : 'unittest', through.split(' ')[0] ?? ''].filter(part => part !== '').join(', '),
    test: through + (isPytest ? 'pytest' : probe.has('manage.py') ? 'python manage.py test' : 'python -m unittest discover'),
    taskTest: isPytest ? through + 'pytest {paths}' : '',
    sources: sources.length > 0 ? sources : ['**/*.py'],
    tests: [...probe.under(['tests', 'test']), '**/test_*.py', '**/*_test.py', '**/conftest.py'],
    tip: isPytest ? 'They are pytest tests: files named test_*.py, shared fixtures in conftest.py.' : '',
  }
}

const go = (): Found => ({
  label: 'Go',
  test: 'go test ./...',
  sources: ['**/*.go'],
  tests: ['**/*_test.go', '**/testdata/**'],
  tip: 'They sit beside the code in *_test.go files; prefer the external test package (package x_test), which sees the public API alone.',
})

const jvm = (probe: Probe): Found => {
  const isMaven = probe.has('pom.xml')

  return {
    label: isMaven ? 'JVM, Maven' : 'JVM, Gradle',
    test: isMaven ? (probe.has('mvnw') ? './mvnw' : 'mvn') + ' -q test' : (probe.has('gradlew') ? './gradlew' : 'gradle') + ' test',
    sources: ['src/main/**', '**/src/main/**'],
    tests: ['src/test/**', '**/src/test/**'],
  }
}

const dotnet = (): Found => ({
  label: '.NET',
  test: 'dotnet test',
  sources: ['**/*.{cs,fs,vb}'],
  tests: ['tests/**', 'test/**', '**/*Tests/**', '**/*Test/**'],
  tip: 'They live in the test projects (the folders named *Tests).',
})

const php = (probe: Probe): Found => {
  const manifest = parsed(probe.read('composer.json'))
  const deps = { ...fields(manifest.require), ...fields(manifest['require-dev']) }
  const isPest = 'pestphp/pest' in deps
  const isUnit = 'phpunit/phpunit' in deps || probe.has('phpunit.xml') || probe.has('phpunit.xml.dist')
  const sources = probe.under(['src', 'app', 'lib'])

  return {
    label: ['PHP', isPest ? 'Pest' : isUnit ? 'PHPUnit' : '', 'composer'].filter(part => part !== '').join(', '),
    test: isPest ? 'vendor/bin/pest' : isUnit ? 'vendor/bin/phpunit' : 'test' in fields(manifest.scripts) ? 'composer test' : '',
    taskTest: isPest ? 'vendor/bin/pest {paths}' : isUnit ? 'vendor/bin/phpunit {paths}' : '',
    sources: sources.length > 0 ? sources : ['**/*.php'],
    tests: ['tests/**'],
  }
}

const ruby = (probe: Probe): Found => {
  const isSpec = probe.has('.rspec') || probe.hasDir('spec') || /rspec/.test(probe.read('Gemfile'))
  const sources = probe.under(['lib', 'app'])

  return {
    label: 'Ruby, ' + (isSpec ? 'RSpec' : 'minitest'),
    test: isSpec ? 'bundle exec rspec' : probe.has('bin/rails') ? 'bin/rails test' : 'bundle exec rake test',
    taskTest: isSpec ? 'bundle exec rspec {paths}' : '',
    sources: sources.length > 0 ? sources : ['**/*.rb'],
    tests: [isSpec ? 'spec/**' : 'test/**'],
  }
}

const elixir = (): Found => ({ label: 'Elixir, mix', test: 'mix test', taskTest: 'mix test {paths}', sources: ['lib/**'], tests: ['test/**'] })

const swift = (): Found => ({ label: 'Swift', test: 'swift test', sources: ['Sources/**'], tests: ['Tests/**'] })

const dart = (probe: Probe): Found => {
  const isFlutter = /^\s*flutter:\s*$/m.test(probe.read('pubspec.yaml'))
  const sources = probe.under(['lib', 'bin'])

  return {
    label: isFlutter ? 'Dart, Flutter' : 'Dart',
    test: isFlutter ? 'flutter test' : 'dart test',
    taskTest: (isFlutter ? 'flutter test' : 'dart test') + ' {paths}',
    sources: sources.length > 0 ? sources : ['lib/**'],
    tests: ['test/**', 'integration_test/**'],
  }
}

const cmake = (probe: Probe): Found => {
  const sources = probe.under(['src', 'include', 'lib'])
  const tests = probe.under(['tests', 'test'])

  return {
    label: 'C/C++, CMake',
    test: 'cmake -S . -B build && cmake --build build && ctest --test-dir build --output-on-failure',
    sources: sources.length > 0 ? sources : ['**/*.{c,cc,cpp,cxx,h,hh,hpp}'],
    tests: tests.length > 0 ? tests : ['tests/**'],
  }
}

const PLUGIN = /(^|\/)\.claude-plugin\/plugin\.json$/

// A Claude Code plugin has no package.json and no build: Claude Code runs its
// modules as they are, and its own command line validates and tests it. A
// marketplace's plugins are one toolchain, tested one after the other.
const plugin = (probe: Probe): Found | null => {
  const members = probe.find(PLUGIN).map(path => folderOf(folderOf(path)))
  const within = (member: string, rest: string): string => (member === '' ? '' : member + '/') + rest

  if (members.length === 0) {
    return null
  }

  return {
    label: members.length === 1 ? 'Claude Code plugin' : 'Claude Code plugins (' + members.length + ')',
    test: members
      .flatMap(member => [
        'claude plugin validate ' + quoted(member === '' ? '.' : member),
        ...(probe.hasDir(within(member, 'tests')) ? ['claude plugin test ' + quoted(member === '' ? '.' : member)] : []),
      ])
      .join(' && '),
    sources: members.flatMap(member =>
      ['hooks', 'types', 'skills', 'commands', 'agents'].filter(dir => probe.hasDir(within(member, dir))).map(dir => within(member, dir) + '/**'),
    ),
    tests: [...members.map(member => within(member, 'tests/**')), '**/*.test.{ts,tsx}'],
    tip: 'They are *.test.ts or *.test.tsx files in a plugin\'s tests/ folder, written with claude-code/testing (test, expect, mock); claude plugin test <folder> runs one plugin\'s.',
  }
}

/** A family whose manifest is known by its name alone, in the toolchain's own folder. */
const named = (manifest: RegExp) => (path: string): string | null =>
  manifest.test(path.split('/').at(-1) ?? '') ? folderOf(path) : null

const FAMILIES: Family[] = [
  { kind: 'node', root: named(/^package\.json$/), find: node },
  { kind: 'deno', root: named(/^deno\.jsonc?$/), find: deno },
  { kind: 'rust', root: named(/^Cargo\.toml$/), find: rust },
  { kind: 'python', root: named(/^(pyproject\.toml|setup\.py|setup\.cfg|requirements\.txt|Pipfile)$/), find: python },
  { kind: 'go', root: named(/^go\.mod$/), find: go },
  { kind: 'jvm', root: named(/^(pom\.xml|build\.gradle(\.kts)?)$/), find: jvm },
  { kind: 'dotnet', root: named(/\.(sln|csproj|fsproj|vbproj)$/), find: dotnet },
  { kind: 'php', root: named(/^composer\.json$/), find: php },
  { kind: 'ruby', root: named(/^Gemfile$/), find: ruby },
  { kind: 'elixir', root: named(/^mix\.exs$/), find: elixir },
  { kind: 'swift', root: named(/^Package\.swift$/), find: swift },
  { kind: 'dart', root: named(/^pubspec\.yaml$/), find: dart },
  { kind: 'cmake', root: named(/^CMakeLists\.txt$/), find: cmake },
  { kind: 'plugin', root: path => (/(^|\/)\.claude-plugin\/(marketplace|plugin)\.json$/.test(path) ? folderOf(folderOf(path)) : null), find: plugin },
]

/** The files whose text a family reads, beside their being there. */
export const isRead = (path: string): boolean =>
  /^(package\.json|deno\.jsonc?|composer\.json|pyproject\.toml|requirements(-dev)?\.txt|setup\.cfg|tox\.ini|Pipfile|Gemfile|pubspec\.yaml|Makefile|justfile)$/.test(path.split('/').at(-1) ?? '')

/** The folders a scan does not go into: what is fetched or built, never written. */
export const isSkipped = (dir: string): boolean =>
  (dir.startsWith('.') && dir !== '.config' && dir !== '.claude-plugin') ||
  ['node_modules', 'target', 'dist', 'build', 'out', 'vendor', 'venv', 'env', 'coverage', '__pycache__', 'Pods', 'DerivedData', 'bower_components'].includes(dir)

const MOST = 6


/**
 * The toolchains of a project, the shallowest first. entries are the paths a
 * scan saw from the project's root, a folder's ending in a slash; contents
 * holds the text of those isRead names.
 *
 * A manifest under another of its family is that one's (a workspace's
 * member, a module of a build), so each family is counted once per tree.
 */
export const detect = (entries: readonly string[], contents: Readonly<Record<string, string>>): Toolchain[] => {
  const seen = new Set(entries)
  const files = entries.filter(entry => !entry.endsWith('/'))
  const probeAt = (root: string): Probe => {
    const prefix = root === '' ? '' : root + '/'
    const hasDir = (dir: string): boolean => seen.has(prefix + dir + '/')

    return {
      has: file => seen.has(prefix + file),
      hasDir,
      read: file => contents[prefix + file] ?? '',
      under: dirs => dirs.filter(hasDir).map(dir => dir + '/**'),
      children: () =>
        entries
          .filter(entry => entry.endsWith('/') && entry.startsWith(prefix) && !entry.slice(prefix.length, -1).includes('/'))
          .map(entry => entry.slice(prefix.length, -1))
          .filter(dir => dir !== ''),
      find: pattern => files.filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length)).filter(file => pattern.test(file)),
    }
  }
  const found: (Found & { kind: string; root: string; manifest: string })[] = []

  for (const family of FAMILIES) {
    const manifests = files
      .flatMap(file => {
        const root = family.root(file)

        return root === null ? [] : [{ file, root }]
      })
      .sort((a, b) => depthOf(a.root) - depthOf(b.root) || a.file.localeCompare(b.file))
    const roots: string[] = []

    for (const { file: manifest, root } of manifests) {

      if (roots.some(kept => kept === root || kept === '' || root.startsWith(kept + '/'))) {
        continue
      }

      const one = family.find(probeAt(root))

      if (one !== null) {
        roots.push(root)
        found.push({ ...one, kind: family.kind, root, manifest })
      }
    }
  }

  if (found.length === 0) {
    // No toolchain atelier knows, yet the project may say how it is tested.
    const target = /^test\s*:/m
    const test = target.test(contents.Makefile ?? '') ? 'make test' : target.test(contents.justfile ?? '') ? 'just test' : ''

    return test === ''
      ? []
      : [{ kind: 'make', root: '', manifest: test === 'make test' ? 'Makefile' : 'justfile', label: test, team: 'testers', test, taskTest: '', sources: [], tests: [], notes: 'The tests run with: ' + test + '.' }]
  }

  const kept = found.sort((a, b) => depthOf(a.root) - depthOf(b.root)).slice(0, MOST)
  const names = new Set<string>()

  return kept.map(one => {
    const prefix = one.root === '' ? '' : one.root + '/'
    const isAlone = kept.filter(other => other.kind === one.kind).length === 1
    const place = (one.root.split('/').at(-1) ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20)
    const wanted = 'testers-' + one.kind + (isAlone || place === '' ? '' : '-' + place)
    let team = wanted

    for (let n = 2; names.has(team); n += 1) {
      team = wanted + '-' + n
    }

    names.add(team)

    const test = one.test === '' || one.root === '' ? one.test : 'cd ' + quoted(one.root) + ' && ' + one.test

    return {
      kind: one.kind,
      root: one.root,
      manifest: one.manifest,
      label: one.label,
      team,
      test,
      // A command run inside a folder cannot take paths written from the root.
      taskTest: one.root === '' ? one.taskTest ?? '' : '',
      sources: one.sources.map(glob => prefix + glob),
      tests: one.tests.map(glob => prefix + glob),
      notes: [
        'Your toolchain: ' + one.label + (one.root === '' ? '' : ', under ' + one.root + '/') + '.',
        test === '' ? '' : 'Its tests run with: ' + test + '.',
        one.tip ?? '',
        'Follow the layout and the naming of the tests already there.',
      ]
        .filter(part => part !== '')
        .join(' '),
    }
  })
}
