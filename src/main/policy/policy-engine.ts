/**
 * Evaluates a versioned rule set against one classification and returns the
 * providers the router may choose from.
 *
 * An empty result is a valid outcome and must stay one: falling back to "any
 * provider" when nothing qualifies would turn the strictest case into the
 * most permissive.
 */

import type { RegistryEntry } from '../routing/provider-registry'
import { atLeast, isProtectionLevel, SENSITIVITY_ORDER } from './policy-types'
import type { Classification, PolicySet, PolicyDecision, PolicyRule } from './policy-types'

/**
 * The first rule set. One substantive rule plus the unknown-residency floor.
 * Rules are checked from the highest minSensitivity downward; the first match
 * wins, so ordering here is part of the definition.
 */
export const DEFAULT_POLICY: PolicySet = {
  version: '2026-08-26.1',
  rules: [
    {
      id: 'sensitive-stays-ch',
      minSensitivity: 'high',
      allowedResidency: ['CH', 'on-device']
    },
    {
      id: 'no-unverified-endpoints',
      minSensitivity: 'medium',
      allowedResidency: ['CH', 'on-device', 'EU', 'US']
    }
  ]
}

export function evaluate(
  policy: PolicySet,
  classification: Classification,
  candidates: RegistryEntry[]
): PolicyDecision {
  // A level this vocabulary does not know is the strictest case, not the most
  // permissive one. Without this check it matches no rule, and the `!rule`
  // branch below hands back every candidate — including US residency and
  // unverified tenant endpoints. That branch is right for `low`, which
  // legitimately matches no rule (pinned in tests/unit/policy-engine.test.ts);
  // it is wrong for a value that should never have arrived.
  //
  // audio-residency.ts measured this on 2026-10-25 and guarded ITS OWN call
  // site. The other two callers — service-layer.ts:99 and
  // residency-guard.ts:56 — did not, and a guard on one source does not
  // protect a path that does not pass it. So the check belongs here, on the
  // level every path has to cross.
  if (!isProtectionLevel(classification.level)) {
    return { allowed: [], appliedRule: null, policyVersion: policy.version }
  }

  // Of the rules that apply, the one with the highest threshold wins — that
  // is the strictest. Never resolve this by counting allowedResidency
  // entries; that would make the outcome depend on how the rule set happens
  // to be written. Note the `>` below is strict: two rules sharing the same
  // minSensitivity ARE resolved by list order (the first one encountered
  // wins). That is not a supported way to express a policy — a rule set
  // with such a tie is an authoring error, not a case this function
  // arbitrates meaningfully.
  //
  // DEBT: a rule's own `minSensitivity` is trusted, because every PolicySet in
  // this build comes from typed code -- DEFAULT_POLICY above, or the typed
  // `policy` option of transcription/job-runner.ts -- and the well-formedness
  // of DEFAULT_POLICY is pinned in tests/unit/policy-engine.test.ts
  // -> validate it here as soon as a PolicySet reaches evaluate() from outside
  // typed code: a file, the database, an IPC payload, a tenant setting.
  //
  // This is the OTHER HALF of the fail-open the guard above closes, and it has
  // the same shape: `atLeast` compares SENSITIVITY_ORDER[threshold], which is
  // undefined for a threshold outside the vocabulary, so every comparison is
  // false and the rule never fires. It does not raise -- it DROPS that rule,
  // and the decision falls through to a looser rule or to the `!rule` branch,
  // which permits every candidate. Measured 2026-10-25: `minSensitivity:
  // 'bogus'` at level `critical` returned [local, us], appliedRule null.
  //
  // Deliberately not fixed here, because the semantics are an architecture
  // decision that belongs to whoever introduces that loader: refusing the
  // whole set (`allowed: []`) is loud, but one typo then stops all routing and
  // `appliedRule: null` does not say why; reading the bad threshold as
  // `critical` instead guesses what the author meant.
  const rule = policy.rules
    .filter((candidate) => atLeast(SENSITIVITY_ORDER, classification.level, candidate.minSensitivity))
    .reduce<PolicyRule | null>(
      (strictest, current) =>
        strictest === null ||
        SENSITIVITY_ORDER[current.minSensitivity] > SENSITIVITY_ORDER[strictest.minSensitivity]
          ? current
          : strictest,
      null
    )

  if (!rule) {
    return {
      allowed: candidates.map((c) => c.config.id),
      appliedRule: null,
      policyVersion: policy.version
    }
  }

  return {
    allowed: candidates
      .filter((c) => rule.allowedResidency.includes(c.origin.residency))
      .map((c) => c.config.id),
    appliedRule: rule.id,
    policyVersion: policy.version
  }
}
