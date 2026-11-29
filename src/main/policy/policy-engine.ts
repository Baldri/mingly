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
