/**
 * The production licence HMAC key goes to the job that ships an artefact, and
 * to no other.
 *
 * `MINGLY_LICENSE_SECRET` is the key that signs and validates licences. Four
 * CI jobs used to receive it -- typecheck, test, lint and build -- because each
 * needs `src/main/services/_license-secret.ts` to EXIST before tsc, vitest,
 * the typed lint rules or esbuild can resolve the import from
 * `license-activation.ts`. That file is generated and gitignored.
 *
 * Needing the file is not the same as needing a usable key. Run
 * `scripts/inject-secret.ts` without the variable and it writes the publicly
 * known dev fallback at exit 0; only `--require-production` (the
 * `verify:license-secret` script) turns a missing secret into a stop, and only
 * the packaging paths pass it -- see
 * `tests/unit/packaging-paths-license-gate.test.ts`.
 *
 * Measured 2026-11-30 against the fallback: typecheck 0, lint 0, the full
 * suite 0 (3204 tests in 170 files), build:main 0, build:renderer 0. So the
 * key bought those four jobs nothing, while putting it within reach of every
 * devDependency that runs in them -- and the dependency audit of this repo has
 * all of its open findings in devDependencies.
 *
 * WHY THIS FILE EXISTS rather than trusting the edit:
 *
 * An `env:` block is three lines and reads like boilerplate. The next job that
 * needs the generated module will be written by copying an existing one, and
 * copying the wrong one brings the key back without anybody deciding to. A
 * reviewer cannot see the difference between a job that needs the file and a
 * job that needs the key; this test states which is which.
 *
 * The scan deliberately serialises the WHOLE job subtree and looks for
 * `secrets.MINGLY_LICENSE_SECRET` in it, rather than reading `steps[].env`.
 * A step-level check is blind to the same key arriving one level up as a
 * job-level or workflow-level `env:`, or through `with:` -- which is the
 * cheapest way for this to come back while the test stays green. A guard that
 * interrogates one spelling does not protect against another spelling of the
 * same state.
 *
 * WHAT THIS DOES NOT CHECK, and what covers it instead:
 *
 *  - That the gate WORKS on the release path:
 *    `tests/unit/packaging-paths-license-gate.test.ts` does that, and
 *    `tests/unit/license-secret-injection.test.ts` covers the script itself.
 *    This file only checks WHO is handed the key.
 *  - A reusable workflow called with `secrets: inherit`, which would pass
 *    everything without naming it. Nothing of that shape exists here; if one
 *    is added, this scan cannot see into it.
 *  - Any other secret. The signing and notarisation credentials have their own
 *    reasons to be where they are, and the comment in the release job explains
 *    why CSC vars must not reach the Linux and Windows jobs.
 */

import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { parse as parseYaml } from 'yaml'

const ROOT = path.resolve(__dirname, '../..')
const WORKFLOW_DIR = path.join(ROOT, '.github/workflows')

/** How the key is spelled wherever a workflow reads it. */
const SECRET_REF = 'secrets.MINGLY_LICENSE_SECRET'

/**
 * The only jobs that ship something a user activates a licence against, and so
 * the only ones that need a key that can actually sign. Adding a name here is
 * a decision; it should cost a review comment.
 */
const ENTITLED_JOBS = new Set(['release'])

/**
 * Jobs that need the generated module to exist. Listed so that removing the
 * `env:` block cannot be "fixed" by deleting the step that generates it --
 * that would turn a green test into a broken typecheck.
 */
const NEEDS_THE_MODULE: Record<string, string> = {
  typecheck: 'inject-secret.ts',
  test: 'inject-secret.ts',
  lint: 'inject-secret.ts',
  // prebuild:main is an npm lifecycle hook and runs the injection itself.
  build: 'build:main',
}

interface Step {
  name?: string
  run?: string
  env?: Record<string, unknown>
}

interface Job {
  steps?: Step[]
}

interface Workflow {
  file: string
  jobs: Record<string, Job>
}

function workflows(): Workflow[] {
  if (!fs.existsSync(WORKFLOW_DIR)) return []

  return fs
    .readdirSync(WORKFLOW_DIR)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((file) => {
      const parsed = parseYaml(fs.readFileSync(path.join(WORKFLOW_DIR, file), 'utf-8')) as {
        jobs?: Record<string, Job>
      }
      return { file, jobs: parsed.jobs ?? {} }
    })
}

/** Every job whose subtree mentions the key, however it is wired in. */
function jobsReceivingTheKey(): { file: string; job: string }[] {
  const found: { file: string; job: string }[] = []

  for (const { file, jobs } of workflows()) {
    for (const [job, definition] of Object.entries(jobs)) {
      if (JSON.stringify(definition ?? {}).includes(SECRET_REF)) found.push({ file, job })
    }
  }

  return found
}

/** The individual steps that name the key, for reporting and for the control. */
function stepsNamingTheKey(): { file: string; job: string; step: string }[] {
  const found: { file: string; job: string; step: string }[] = []

  for (const { file, jobs } of workflows()) {
    for (const [job, definition] of Object.entries(jobs)) {
      for (const step of definition?.steps ?? []) {
        if (JSON.stringify(step.env ?? {}).includes(SECRET_REF)) {
          found.push({ file, job, step: step.name ?? step.run ?? '<unnamed>' })
        }
      }
    }
  }

  return found
}

describe('the licence signing key reaches only the job that ships', () => {
  it('parses the workflows and finds the jobs this file reasons about', () => {
    // Positive control for everything below. An empty or renamed workflow
    // directory would make the next assertion pass by finding nothing, and
    // "no job holds the key" would then be a measurement of nothing.
    const names = workflows().flatMap(({ jobs }) => Object.keys(jobs))

    expect(names).toContain('release')
    for (const job of Object.keys(NEEDS_THE_MODULE)) expect(names).toContain(job)
  })

  it('gives it to no job besides the release job', () => {
    const unentitled = jobsReceivingTheKey().filter(({ job }) => !ENTITLED_JOBS.has(job))

    expect(
      unentitled,
      `These jobs receive ${SECRET_REF} without shipping an artefact. They need ` +
        `_license-secret.ts to exist, which inject-secret.ts writes from the dev ` +
        `fallback without any variable. Drop the env: block; if a job genuinely ` +
        `needs a signing key, add it to ENTITLED_JOBS and say why.`,
    ).toEqual([])
  })

  it('still gives it to the release job, in both steps that need it', () => {
    // The other half of the control: without this, deleting every reference
    // would pass the assertion above and ship releases signed with the
    // publicly known dev fallback.
    const release = stepsNamingTheKey().filter(({ job }) => job === 'release')

    expect(release.length).toBeGreaterThanOrEqual(2)
    expect(release.map(({ step }) => step).join(' | ')).toMatch(/licence secret is present/i)
  })

  it('leaves every job that needs the generated module able to generate it', () => {
    // Guards the degenerate fix: dropping the env: block is right, dropping
    // the step is not -- the import in license-activation.ts would not resolve.
    for (const [job, marker] of Object.entries(NEEDS_THE_MODULE)) {
      const steps = workflows()
        .flatMap(({ jobs }) => jobs[job]?.steps ?? [])
        .map((step) => step.run ?? '')

      expect(
        steps.some((run) => run.includes(marker)),
        `Job "${job}" no longer runs anything matching "${marker}", so ` +
          `_license-secret.ts is never written and the main-process tsconfig ` +
          `has an unresolved import.`,
      ).toBe(true)
    }
  })
})
