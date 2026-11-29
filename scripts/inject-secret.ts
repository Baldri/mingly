/**
 * Build-time secret injection for license validation.
 *
 * Reads MINGLY_LICENSE_SECRET from the environment (or a .env file) and
 * generates a TypeScript module that exports the secret. That file is
 * gitignored, so the secret never reaches the public repository.
 *
 * Usage:
 *   npx tsx scripts/inject-secret.ts
 *   npx tsx scripts/inject-secret.ts --require-production
 *   npx tsx scripts/inject-secret.ts --out <path> --env <path>
 *
 * `--require-production` turns a missing secret from a warning into a stop.
 * The packaging scripts (`pack`, `dist`, ...) pass it; `prebuild:main`, which
 * also covers `npm run dev` and CI, does not.
 *
 * All the logic lives in ./lib/license-secret so that it can be tested.
 */

import { join } from 'path'

import { parseArgs, runInjection } from './lib/license-secret'

const DEFAULT_OUT = join(__dirname, '..', 'src', 'main', 'services', '_license-secret.ts')
const DEFAULT_ENV = join(__dirname, '..', '.env')

try {
  const args = parseArgs(process.argv.slice(2))
  const outcome = runInjection({
    env: process.env,
    outPath: args.outPath ?? DEFAULT_OUT,
    envPath: args.envPath ?? DEFAULT_ENV,
    requireProduction: args.requireProduction,
  })

  if (outcome.code === 0) {
    console.log(`[inject-secret] ${outcome.message}`)
  } else {
    console.error(`[inject-secret] ${outcome.message}`)
  }
  process.exit(outcome.code)
} catch (error) {
  console.error(`[inject-secret] ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
