/**
 * Build-time licence secret: resolution, decision, and the generated module.
 *
 * Split out of `scripts/inject-secret.ts` so the decision can be tested.
 * The script itself now only parses argv and exits; everything that decides
 * anything lives here. `tests/unit/license-secret-injection.test.ts` imports
 * this file, which also pulls it into `tsconfig.test.json` and therefore into
 * the typecheck gate that `scripts/` is otherwise outside of.
 */

import { existsSync, readFileSync, writeFileSync } from 'fs'

export const ENV_VAR = 'MINGLY_LICENSE_SECRET'

/**
 * The key a build falls back to when no secret is configured. It is a real
 * HMAC key, just a publicly known one: anything signed with it validates in
 * any build that also uses it, and nothing signed with the production key
 * validates at all. Right for `npm run dev`, never for something shipped.
 */
export const DEV_FALLBACK = 'mingly-dev-secret-not-for-production'

/**
 * A placeholder that must never be taken for a secret. `.env.example` ships
 * the key EMPTY rather than carrying this string -- an empty value is already
 * rejected by the `(.+)` in `loadEnvSecret`. The check stays because a `.env`
 * copied from an older example, or typed by hand from a doc, can still hold
 * it. An earlier version of this comment claimed `.env.example` ships the
 * placeholder; it did not mention the variable at all.
 */
const ENV_PLACEHOLDER = 'your-secret-here'

/**
 * What the generated module on disk currently holds. `unreadable` is kept
 * apart from `absent` on purpose: "I cannot read this" is not "there is
 * nothing here", and only the second one is safe to overwrite.
 */
export type ExistingModule = 'absent' | 'production' | 'fallback' | 'unreadable'

export type Decision =
  | { action: 'write-production'; secret: string }
  | { action: 'write-fallback' }
  | { action: 'keep-existing' }
  | { action: 'fail'; reason: string }

export interface DecisionInput {
  /** The secret the environment or `.env` yielded, if any. */
  secret: string | undefined
  /** What the generated module on disk holds right now. */
  existing: ExistingModule
  /** True for a packaging build (`pack`, `dist`, ...), false for dev and CI. */
  requireProduction: boolean
}

/**
 * The whole policy, as one pure function so the table below is the test.
 *
 *   secret | requireProduction | existing      | action
 *   -------+-------------------+---------------+------------------
 *   yes    | any               | any           | write-production
 *   no     | true              | any           | fail
 *   no     | false             | production    | keep-existing
 *   no     | false             | unreadable    | keep-existing
 *   no     | false             | absent        | write-fallback
 *   no     | false             | fallback      | write-fallback
 */
export function decide(input: DecisionInput): Decision {
  if (input.secret) return { action: 'write-production', secret: input.secret }

  if (input.requireProduction) {
    return {
      action: 'fail',
      reason:
        `No ${ENV_VAR} found, and this is a packaging build.\n` +
        `  A packaged app built with the dev fallback refuses to start its\n` +
        `  licence service at all (license-activation.ts guards on\n` +
        `  IS_PRODUCTION_SECRET), so the failure lands in a user's hands\n` +
        `  rather than here. Set ${ENV_VAR} in the environment or in .env.`,
    }
  }

  // No secret, and the module on disk holds a real one -- or cannot be read,
  // which may well mean the same. Overwriting it with the fallback would
  // destroy it: the file is gitignored, so this machine's copy can be the
  // only one left.
  if (input.existing === 'production' || input.existing === 'unreadable') {
    return { action: 'keep-existing' }
  }

  return { action: 'write-fallback' }
}

/**
 * A `.env` value that begins and ends with the same quote character.
 *
 * In a dotenv file that is almost always the convention bleeding through --
 * the author meant the quotes as delimiters. The two readings differ by a
 * secret (`"abc"` signs with the quotes, `abc` without), and stripping them
 * would be a guess. A wrong guess here is invisible: the build succeeds, the
 * website signs with its own unquoted key, and the shipped app rejects every
 * licence it is handed, after the customer has paid. So a value shaped like
 * this is a reason to stop, not something to quietly repair.
 *
 * Only `.env` is read this way. A value reaching `process.env` has been
 * through a shell, which eats unescaped quotes, so quotes that survive were
 * escaped on purpose or typed into a CI secret field -- where no quoting
 * convention invites them. There they are part of the secret, and
 * `loadEnvSecret` passes them through untouched. That asymmetry is also the
 * escape hatch for a key that really does begin and end with a quote.
 */
function looksQuoteDelimited(value: string): boolean {
  const first = value[0]
  if (first !== '"' && first !== "'") return false
  return value.length >= 2 && value.endsWith(first)
}

/**
 * Environment first, then `.env`.
 *
 * Both paths trim now; the environment path did not. The website trims
 * `LICENSE_HMAC_SECRET` before signing, so a trailing newline on this side
 * alone was enough to bake a different key from the same configured secret.
 * The placeholder is compared after trimming for the same reason: with a
 * trailing space it is still the placeholder, and it used to slip through as
 * a secret.
 */
export function loadEnvSecret(env: NodeJS.ProcessEnv, envPath: string): string | undefined {
  const fromEnv = env[ENV_VAR]?.trim()
  if (fromEnv) return fromEnv

  if (!existsSync(envPath)) return undefined

  const content = readFileSync(envPath, 'utf-8')
  const match = content.match(new RegExp(`^${ENV_VAR}=(.+)$`, 'm'))
  if (!match || !match[1]) return undefined

  const value = match[1].trim()
  if (!value || value === ENV_PLACEHOLDER) return undefined

  if (looksQuoteDelimited(value)) {
    throw new Error(
      `${ENV_VAR} in ${envPath} is wrapped in quotes.\n` +
        `  This file is read with a plain regular expression, not a dotenv\n` +
        `  parser, so the quotes would become part of the HMAC key. The\n` +
        `  website signs licence keys with LICENSE_HMAC_SECRET exactly as it\n` +
        `  is configured, so a build with the quotes baked in rejects every\n` +
        `  key it is given -- silently, after the customer has paid. Remove\n` +
        `  the quotes; if the secret itself begins and ends with one, set\n` +
        `  ${ENV_VAR} in the environment rather than in this file.`
    )
  }

  return value
}

export function readExisting(outPath: string): ExistingModule {
  if (!existsSync(outPath)) return 'absent'
  try {
    const content = readFileSync(outPath, 'utf-8')
    return /^export const IS_PRODUCTION_SECRET = true$/m.test(content) ? 'production' : 'fallback'
  } catch {
    return 'unreadable'
  }
}

/**
 * `JSON.stringify` rather than a quoted template hole: a secret containing a
 * quote or a backslash would otherwise emit TypeScript that does not compile,
 * or worse, compiles to a different string than the one that was configured.
 */
export function renderModule(secret: string, isProduction: boolean): string {
  return `// AUTO-GENERATED -- do not edit. Regenerated on every build.
export const LICENSE_HMAC_SECRET = ${JSON.stringify(secret)}
export const IS_PRODUCTION_SECRET = ${String(isProduction)}
`
}

export interface InjectionOptions {
  env: NodeJS.ProcessEnv
  outPath: string
  envPath: string
  requireProduction: boolean
}

export interface InjectionOutcome {
  code: 0 | 1
  action: Decision['action']
  message: string
}

export function runInjection(options: InjectionOptions): InjectionOutcome {
  const secret = loadEnvSecret(options.env, options.envPath)
  const decision = decide({
    secret,
    existing: readExisting(options.outPath),
    requireProduction: options.requireProduction,
  })

  switch (decision.action) {
    case 'fail':
      return { code: 1, action: 'fail', message: decision.reason }

    case 'keep-existing':
      return {
        code: 0,
        action: 'keep-existing',
        message:
          `No ${ENV_VAR} found, but ${options.outPath} already holds a secret ` +
          `that is not the dev fallback. Keeping it -- nothing was overwritten.`,
      }

    case 'write-fallback':
      writeFileSync(options.outPath, renderModule(DEV_FALLBACK, false), 'utf-8')
      return {
        code: 0,
        action: 'write-fallback',
        message: `No ${ENV_VAR} found -- wrote the dev fallback. This build cannot activate real licence keys.`,
      }

    case 'write-production':
      writeFileSync(options.outPath, renderModule(decision.secret, true), 'utf-8')
      return { code: 0, action: 'write-production', message: 'Production secret injected.' }
  }
}

export interface CliArgs {
  requireProduction: boolean
  outPath?: string
  envPath?: string
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { requireProduction: false }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--require-production') {
      args.requireProduction = true
      continue
    }
    if (arg === '--out' || arg === '--env') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} needs a path`)
      }
      if (arg === '--out') args.outPath = value
      else args.envPath = value
      i++
      continue
    }
    throw new Error(`Unknown argument: ${String(arg)}`)
  }

  return args
}
