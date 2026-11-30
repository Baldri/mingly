/**
 * Every path that produces a packaged app must pass the licence-secret gate.
 *
 * `scripts/inject-secret.ts --require-production` (the `verify:license-secret`
 * script) is what stops a packaging run that has no `MINGLY_LICENSE_SECRET`.
 * Without it, `prebuild:main` writes the publicly known dev fallback as the
 * licence HMAC key, at exit 0, and the only thing left is the runtime guard in
 * `license-activation.ts` -- which fires in a user's hands, three steps from
 * the cause.
 *
 * WHY THIS FILE EXISTS, rather than trusting the guard where it was put:
 *
 * The guard went into the npm scripts first. The CI release job never passes
 * through any of them -- it runs `npm run build` and then `npx electron-builder
 * --publish always` directly -- so a second commit had to add the step there
 * too. A guard that interrogates one SOURCE does not protect a PATH that never
 * reaches it. The same shape was still open in `justfile`'s `package` recipe
 * after that: `npm run build && npx electron-builder -m`, unguarded, producing
 * a distributable macOS artefact.
 *
 * Fixing that one line closes the path. Only an enumeration closes the class,
 * so this file enumerates instead: find every site that invokes
 * electron-builder, in each of the three places a site can live, and require
 * the gate on each. A new packaging entry point now has to argue with a test.
 *
 * WHAT THIS DOES NOT CHECK, and what covers it instead:
 *
 *  - That the gate WORKS. `tests/unit/license-secret-injection.test.ts` does
 *    that, including three child-process tests against the real CLI. This file
 *    only checks that the gate is ON every path -- the two failures are
 *    independent and need separate instruments.
 *  - A packaging path outside these three files: a developer typing
 *    `npx electron-builder` by hand, a Makefile, a shell script nobody
 *    committed. Nothing in a repository can see those. The runtime guard in
 *    `license-activation.ts` remains the last line for them, and that is
 *    exactly why it should stay even once every build-time path is covered.
 *  - Whether the workflow step ORDER is also the execution order for anything
 *    other than steps within one job. Cross-job ordering via `needs:` is not
 *    modelled; a gate in job A does not protect job B, and the per-job
 *    assertion below is deliberately the stricter reading.
 */

import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { parse as parseYaml } from 'yaml'

const ROOT = path.resolve(__dirname, '../..')

/** The npm script that refuses a packaging run without a production secret. */
const GUARD = 'verify:license-secret'
/** Any invocation of the packager, however it is spelled. */
const BUILDER = 'electron-builder'

function read(relative: string): string {
  return fs.readFileSync(path.join(ROOT, relative), 'utf-8')
}

const pkg = JSON.parse(read('package.json')) as {
  scripts: Record<string, string>
}

/**
 * True when running `npm run <name>` reaches the gate -- directly, or through
 * another npm script it chains to. `seen` guards against a cycle in the
 * scripts, which would otherwise hang the suite rather than fail it.
 */
function scriptReachesGuard(name: string, seen: Set<string> = new Set()): boolean {
  const command = pkg.scripts[name]
  if (!command || seen.has(name)) return false
  seen.add(name)

  if (command.includes(GUARD)) return true

  for (const match of command.matchAll(/npm run ([\w:.-]+)/g)) {
    if (scriptReachesGuard(match[1]!, seen)) return true
  }
  return false
}

/** Scripts that invoke the packager. The gate script itself does not. */
function packagingScripts(): [string, string][] {
  return Object.entries(pkg.scripts).filter(([, command]) => command.includes(BUILDER))
}

/**
 * True when running `npm run <name>` ends up invoking the packager, directly
 * or through another script. Needed because a just recipe may delegate --
 * `package: npm run dist:mac` packages without the word appearing in it.
 */
function scriptPackages(name: string, seen: Set<string> = new Set()): boolean {
  const command = pkg.scripts[name]
  if (!command || seen.has(name)) return false
  seen.add(name)

  if (command.includes(BUILDER)) return true

  for (const match of command.matchAll(/npm run ([\w:.-]+)/g)) {
    if (scriptPackages(match[1]!, seen)) return true
  }
  return false
}

interface Recipe {
  name: string
  body: string
}

/**
 * A just recipe is a name at column 0 followed by `:`, then an indented body.
 * `:=` is an assignment, not a recipe, hence the lookahead.
 */
function justRecipes(): Recipe[] {
  if (!fs.existsSync(path.join(ROOT, 'justfile'))) return []

  const recipes: Recipe[] = []
  let current: Recipe | null = null

  for (const line of read('justfile').split('\n')) {
    const header = /^([A-Za-z][\w-]*)\s*:(?!=)/.exec(line)
    if (header) {
      current = { name: header[1]!, body: '' }
      recipes.push(current)
      continue
    }
    if (current && /^[ \t]+\S/.test(line)) {
      current.body += `${line}\n`
      continue
    }
    if (!/^[ \t]*(#.*)?$/.test(line)) current = null
  }

  return recipes
}

/** True when a recipe body ends up invoking the packager, however indirectly. */
function recipePackages(body: string): boolean {
  if (body.includes(BUILDER)) return true
  for (const match of body.matchAll(/npm run ([\w:.-]+)/g)) {
    if (scriptPackages(match[1]!, new Set())) return true
  }
  return false
}

/** True when a recipe body reaches the gate, directly or via an npm script. */
function recipeReachesGuard(body: string): boolean {
  if (body.includes(GUARD)) return true
  for (const match of body.matchAll(/npm run ([\w:.-]+)/g)) {
    if (scriptReachesGuard(match[1]!, new Set())) return true
  }
  return false
}

interface WorkflowStep {
  name?: string
  run?: string
}

interface PackagingStep {
  file: string
  job: string
  step: string
}

/** Every workflow step that invokes the packager without an earlier gate step. */
function unguardedWorkflowSteps(): PackagingStep[] {
  const dir = path.join(ROOT, '.github/workflows')
  if (!fs.existsSync(dir)) return []

  const unguarded: PackagingStep[] = []

  for (const file of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    const parsed = parseYaml(fs.readFileSync(path.join(dir, file), 'utf-8')) as {
      jobs?: Record<string, { steps?: WorkflowStep[] }>
    }

    for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
      const steps = job.steps ?? []

      steps.forEach((step, index) => {
        if (!step.run?.includes(BUILDER)) return

        const gated = steps
          .slice(0, index)
          .some((earlier) => earlier.run?.includes(GUARD) === true)

        if (!gated) {
          unguarded.push({ file, job: jobName, step: step.name ?? `step ${index + 1}` })
        }
      })
    }
  }

  return unguarded
}

describe('the instruments, before anything is concluded from them', () => {
  // A null finding from any assertion below is worthless until each collector
  // is shown to find something. An empty list reads exactly like "all clear".

  it('finds the packaging scripts in package.json', () => {
    expect(packagingScripts().length).toBeGreaterThan(0)
  })

  it('parses the justfile into recipes, including the known ones', () => {
    const names = justRecipes().map((r) => r.name)
    expect(names).toContain('build')
    expect(names).toContain('package')
    expect(names.length).toBeGreaterThan(4)
  })

  it('finds at least one workflow job that invokes the packager', () => {
    const dir = path.join(ROOT, '.github/workflows')
    const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))
    expect(files.length).toBeGreaterThan(0)

    const invocations = files.flatMap((file) => {
      const parsed = parseYaml(fs.readFileSync(path.join(dir, file), 'utf-8')) as {
        jobs?: Record<string, { steps?: WorkflowStep[] }>
      }
      return Object.values(parsed.jobs ?? {}).flatMap((job) =>
        (job.steps ?? []).filter((step) => step.run?.includes(BUILDER)),
      )
    })
    expect(invocations.length).toBeGreaterThan(0)
  })

  it('discriminates: a delegating recipe still counts as packaging, health does not', () => {
    // `package: npm run dist:mac` packages without the word appearing in it.
    // If this collapses, the justfile assertion passes on an empty set and
    // protects nothing -- which is how the gap below survived the first fix.
    const recipes = justRecipes()
    const named = (name: string) => recipes.find((r) => r.name === name)!.body

    expect(recipePackages(named('package'))).toBe(true)
    expect(recipePackages(named('health'))).toBe(false)
  })

  it('discriminates: the gate script reaches the gate, a plain build does not', () => {
    // Both directions, on sites whose behaviour is known. If these two do not
    // come apart, the detector is measuring something other than the question.
    expect(scriptReachesGuard('pack')).toBe(true)
    expect(scriptReachesGuard('build')).toBe(false)
  })
})

describe('every packaging path passes the licence-secret gate', () => {
  it('npm: every script that invokes the packager runs the gate first', () => {
    const unguarded = packagingScripts()
      .filter(([name]) => !scriptReachesGuard(name))
      .map(([name, command]) => `${name}: ${command}`)

    expect(
      unguarded,
      `These package.json scripts invoke ${BUILDER} without ${GUARD}. ` +
        `Prefix them with "npm run ${GUARD} && ".`,
    ).toEqual([])
  })

  it('just: every recipe that invokes the packager runs the gate first', () => {
    const unguarded = justRecipes()
      .filter((recipe) => recipePackages(recipe.body) && !recipeReachesGuard(recipe.body))
      .map((recipe) => `${recipe.name}: ${recipe.body.trim()}`)

    expect(
      unguarded,
      `These justfile recipes invoke ${BUILDER} without ${GUARD}. ` +
        `Prefix them with "npm run ${GUARD} && ", or call a guarded npm script.`,
    ).toEqual([])
  })

  it('github actions: every step that invokes the packager has a gate step before it', () => {
    const unguarded = unguardedWorkflowSteps().map((s) => `${s.file} / ${s.job} / ${s.step}`)

    expect(
      unguarded,
      `These workflow steps invoke ${BUILDER} with no earlier ${GUARD} step in ` +
        `the same job. Add the step, with MINGLY_LICENSE_SECRET in its env.`,
    ).toEqual([])
  })
})
