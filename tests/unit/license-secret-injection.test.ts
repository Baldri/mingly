/**
 * The build-time licence secret.
 *
 * Two claims are decided here, both from measured damage:
 *
 * 1. A PACKAGING build without MINGLY_LICENSE_SECRET must stop. Before this,
 *    `npm run pack` wrote the publicly known dev fallback as the licence HMAC
 *    key and exited 0 with a single console line. There IS a runtime guard
 *    (license-activation.ts throws in its constructor when `app.isPackaged`
 *    and the secret is the fallback), but it fires in a user's hands, three
 *    steps from its cause. The build is where this belongs.
 *
 * 2. A build without the secret must not DESTROY a production secret an
 *    earlier build already injected. `_license-secret.ts` is gitignored, so
 *    the copy on the machine can be the only one left -- the same shape of
 *    defect as the EncryptedStore that deleted what it could not read.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import {
  DEV_FALLBACK,
  ENV_VAR,
  decide,
  loadEnvSecret,
  parseArgs,
  readExisting,
  renderModule,
  runInjection,
  type ExistingModule,
} from '../../scripts/lib/license-secret'

const REPO_ROOT = resolve(__dirname, '../..')
const REAL_SECRET = 'a-real-production-secret'

let dir: string
let outPath: string
let envPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'license-secret-'))
  outPath = join(dir, '_license-secret.ts')
  envPath = join(dir, '.env')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('decide -- the whole policy', () => {
  const EVERY_EXISTING: ExistingModule[] = ['absent', 'production', 'fallback', 'unreadable']

  it('writes the production secret whenever one is available', () => {
    for (const existing of EVERY_EXISTING) {
      for (const requireProduction of [true, false]) {
        expect(decide({ secret: REAL_SECRET, existing, requireProduction })).toEqual({
          action: 'write-production',
          secret: REAL_SECRET,
        })
      }
    }
  })

  it('fails a packaging build that has no secret, whatever is on disk', () => {
    for (const existing of EVERY_EXISTING) {
      const decision = decide({ secret: undefined, existing, requireProduction: true })
      expect(decision.action).toBe('fail')
    }
  })

  it('names the environment variable in the failure, so the fix is in the message', () => {
    const decision = decide({ secret: undefined, existing: 'absent', requireProduction: true })
    expect(decision.action === 'fail' && decision.reason).toContain(ENV_VAR)
  })

  it('keeps a production secret rather than overwriting it with the fallback', () => {
    expect(decide({ secret: undefined, existing: 'production', requireProduction: false })).toEqual({
      action: 'keep-existing',
    })
  })

  it('keeps an unreadable module too -- unreadable is not empty', () => {
    expect(decide({ secret: undefined, existing: 'unreadable', requireProduction: false })).toEqual({
      action: 'keep-existing',
    })
  })

  it('writes the fallback for an ordinary build with nothing to lose', () => {
    expect(decide({ secret: undefined, existing: 'absent', requireProduction: false })).toEqual({
      action: 'write-fallback',
    })
    expect(decide({ secret: undefined, existing: 'fallback', requireProduction: false })).toEqual({
      action: 'write-fallback',
    })
  })
})

describe('loadEnvSecret', () => {
  it('prefers the environment over the file', () => {
    writeFileSync(envPath, `${ENV_VAR}=from-file\n`, 'utf-8')
    expect(loadEnvSecret({ [ENV_VAR]: 'from-env' }, envPath)).toBe('from-env')
  })

  it('reads the file when the environment is empty', () => {
    writeFileSync(envPath, `OTHER=x\n${ENV_VAR}=from-file\nMORE=y\n`, 'utf-8')
    expect(loadEnvSecret({}, envPath)).toBe('from-file')
  })

  it('ignores the shipped placeholder', () => {
    writeFileSync(envPath, `${ENV_VAR}=your-secret-here\n`, 'utf-8')
    expect(loadEnvSecret({}, envPath)).toBeUndefined()
  })

  it('returns undefined when there is no file at all', () => {
    expect(loadEnvSecret({}, envPath)).toBeUndefined()
  })

  it('trims whitespace around the environment value, as the website does', () => {
    expect(loadEnvSecret({ [ENV_VAR]: ` ${REAL_SECRET}\n` }, envPath)).toBe(REAL_SECRET)
  })

  it('falls through to the file when the environment holds only whitespace', () => {
    writeFileSync(envPath, `${ENV_VAR}=from-file\n`, 'utf-8')
    expect(loadEnvSecret({ [ENV_VAR]: '   ' }, envPath)).toBe('from-file')
  })

  it('ignores the placeholder even with trailing whitespace', () => {
    writeFileSync(envPath, `${ENV_VAR}=your-secret-here  \n`, 'utf-8')
    expect(loadEnvSecret({}, envPath)).toBeUndefined()
  })

  it('refuses a double-quoted value in .env instead of signing with the quotes', () => {
    writeFileSync(envPath, `${ENV_VAR}="${REAL_SECRET}"\n`, 'utf-8')
    expect(() => loadEnvSecret({}, envPath)).toThrow(/quotes/i)
  })

  it('refuses a single-quoted value too', () => {
    writeFileSync(envPath, `${ENV_VAR}='${REAL_SECRET}'\n`, 'utf-8')
    expect(() => loadEnvSecret({}, envPath)).toThrow(new RegExp(ENV_VAR))
  })

  // The other half of the behaviour matrix. Each of the three below is
  // already green before the quote check exists: they are here to catch it
  // reaching too far, not to show that it works.
  it('leaves a quote in the middle of a value alone', () => {
    writeFileSync(envPath, `${ENV_VAR}=ab"cd\n`, 'utf-8')
    expect(loadEnvSecret({}, envPath)).toBe('ab"cd')
  })

  it('leaves mismatched quotes alone rather than guessing', () => {
    writeFileSync(envPath, `${ENV_VAR}="abc'\n`, 'utf-8')
    expect(loadEnvSecret({}, envPath)).toBe(`"abc'`)
  })

  it('passes quotes from the real environment through -- there they are the secret', () => {
    expect(loadEnvSecret({ [ENV_VAR]: `"${REAL_SECRET}"` }, envPath)).toBe(`"${REAL_SECRET}"`)
  })
})

describe('readExisting', () => {
  it('reports absent when nothing is there', () => {
    expect(readExisting(outPath)).toBe('absent')
  })

  it('recognises its own production output', () => {
    writeFileSync(outPath, renderModule(REAL_SECRET, true), 'utf-8')
    expect(readExisting(outPath)).toBe('production')
  })

  it('recognises its own fallback output', () => {
    writeFileSync(outPath, renderModule(DEV_FALLBACK, false), 'utf-8')
    expect(readExisting(outPath)).toBe('fallback')
  })
})

describe('renderModule', () => {
  it('emits a secret that survives a quote and a backslash', () => {
    const awkward = `it's \\ "quoted"`
    const rendered = renderModule(awkward, true)
    expect(rendered).toContain(JSON.stringify(awkward))
    // The round trip is the point: what the module exports must be what was
    // configured, not whatever the quoting happened to produce.
    const exported = rendered.match(/^export const LICENSE_HMAC_SECRET = (.+)$/m)?.[1]
    expect(JSON.parse(String(exported))).toBe(awkward)
  })
})

describe('runInjection -- against a real filesystem', () => {
  it('writes nothing when a packaging build has no secret', () => {
    const outcome = runInjection({ env: {}, outPath, envPath, requireProduction: true })
    expect(outcome.code).toBe(1)
    expect(outcome.action).toBe('fail')
    expect(existsSync(outPath)).toBe(false)
  })

  it('leaves an existing production secret byte-for-byte intact', () => {
    const before = renderModule(REAL_SECRET, true)
    writeFileSync(outPath, before, 'utf-8')

    const outcome = runInjection({ env: {}, outPath, envPath, requireProduction: false })

    expect(outcome.code).toBe(0)
    expect(outcome.action).toBe('keep-existing')
    expect(readFileSync(outPath, 'utf-8')).toBe(before)
  })

  it('still injects the real secret over an older one', () => {
    writeFileSync(outPath, renderModule('an-older-secret', true), 'utf-8')

    const outcome = runInjection({
      env: { [ENV_VAR]: REAL_SECRET },
      outPath,
      envPath,
      requireProduction: true,
    })

    expect(outcome.action).toBe('write-production')
    expect(readFileSync(outPath, 'utf-8')).toContain(JSON.stringify(REAL_SECRET))
  })

  it('writes the fallback for a dev build on a clean tree', () => {
    const outcome = runInjection({ env: {}, outPath, envPath, requireProduction: false })
    expect(outcome.code).toBe(0)
    expect(readFileSync(outPath, 'utf-8')).toContain('IS_PRODUCTION_SECRET = false')
  })
})

describe('parseArgs', () => {
  it('defaults to permissive', () => {
    expect(parseArgs([])).toEqual({ requireProduction: false })
  })

  it('reads the flag and both paths', () => {
    expect(parseArgs(['--require-production', '--out', '/o', '--env', '/e'])).toEqual({
      requireProduction: true,
      outPath: '/o',
      envPath: '/e',
    })
  })

  it('refuses a path option with no path, rather than silently using a default', () => {
    expect(() => parseArgs(['--out'])).toThrow(/needs a path/)
    expect(() => parseArgs(['--out', '--require-production'])).toThrow(/needs a path/)
  })

  it('refuses an unknown argument', () => {
    expect(() => parseArgs(['--force'])).toThrow(/Unknown argument/)
  })
})

describe('the script as the build actually invokes it', () => {
  // The decision functions above are unit-tested, but the claim is about
  // `npm run pack` STOPPING. That is an exit code from a child process, so
  // this is the only test that can decide it.
  const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx')
  const SCRIPT = join(REPO_ROOT, 'scripts', 'inject-secret.ts')

  function run(args: string[], env: NodeJS.ProcessEnv): { status: number; stderr: string } {
    const childEnv = { ...process.env, ...env }
    delete childEnv[ENV_VAR]
    if (env[ENV_VAR]) childEnv[ENV_VAR] = env[ENV_VAR]

    try {
      execFileSync(TSX, [SCRIPT, ...args], { env: childEnv, encoding: 'utf-8', stdio: 'pipe' })
      return { status: 0, stderr: '' }
    } catch (error) {
      const failure = error as { status?: number; stderr?: string }
      return { status: failure.status ?? -1, stderr: failure.stderr ?? '' }
    }
  }

  it('exits non-zero and writes nothing when packaging without a secret', () => {
    const result = run(['--require-production', '--out', outPath, '--env', envPath], {})

    expect(result.status).toBe(1)
    expect(result.stderr).toContain(ENV_VAR)
    expect(existsSync(outPath)).toBe(false)
  })

  it('exits zero for an ordinary build without a secret', () => {
    const result = run(['--out', outPath, '--env', envPath], {})

    expect(result.status).toBe(0)
    expect(readFileSync(outPath, 'utf-8')).toContain('IS_PRODUCTION_SECRET = false')
  })

  it('exits zero when packaging with a secret', () => {
    const result = run(['--require-production', '--out', outPath, '--env', envPath], {
      [ENV_VAR]: REAL_SECRET,
    })

    expect(result.status).toBe(0)
    expect(readFileSync(outPath, 'utf-8')).toContain('IS_PRODUCTION_SECRET = true')
  })

  // The claim that matters for a build: a quoted value does not merely come
  // back odd from a function, it stops the run and leaves no module behind.
  // Without the check this exits 0 and writes a module whose key carries the
  // quotes -- which is the whole failure, and it is silent.
  it('stops even an ordinary build when .env wraps the secret in quotes', () => {
    writeFileSync(envPath, `${ENV_VAR}="${REAL_SECRET}"\n`, 'utf-8')

    const result = run(['--out', outPath, '--env', envPath], {})

    expect(result.status).toBe(1)
    expect(result.stderr).toContain(ENV_VAR)
    expect(existsSync(outPath)).toBe(false)
  })
})

describe('.env.example documents the variable the gate requires', () => {
  // The packaging gate made MINGLY_LICENSE_SECRET load-bearing: without it
  // every pack or dist run stops. The file that documents this project's
  // environment did not name it at all, while the comment on ENV_PLACEHOLDER
  // claimed the placeholder ships there. Both were wrong in the same place.
  // This was a documentation defect rather than an outage only because the
  // failure message names the variable -- discovery by hitting the wall.
  const examplePath = join(REPO_ROOT, '.env.example')
  const example = readFileSync(examplePath, 'utf-8')

  it('documents other variables, so an empty or moved file cannot pass silently', () => {
    // Positive control for the two assertions below. An absent file would make
    // them read like "all clear".
    expect(example).toMatch(/^MINGLY_PORT=/m)
  })

  it('names MINGLY_LICENSE_SECRET', () => {
    expect(
      example,
      `${ENV_VAR} stops every packaging build when absent, but .env.example does not mention it.`,
    ).toMatch(new RegExp(`^${ENV_VAR}=`, 'm'))
  })

  it('copying it to .env still yields no secret, whatever value it carries', () => {
    // A guard, not a reproduction: this already held before the variable was
    // documented, because a missing line yields undefined too. It stays so that
    // documenting the variable can never turn the example into a usable key --
    // an empty value and the `your-secret-here` placeholder both qualify, a
    // real one would not.
    expect(loadEnvSecret({}, examplePath)).toBeUndefined()
  })
})
