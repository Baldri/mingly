/**
 * Policy vocabulary.
 *
 * The sensitivity scale is PIISensitivity — deliberately reused rather than
 * duplicated, so a PII finding and a workspace class are comparable without
 * a translation table that could drift.
 */

import type { PIISensitivity, DetectionSource } from '../privacy/pii-types'
import type { Residency } from '../../shared/provider-types'

/** Rank of each level. Only meaningful through atLeast/maxSensitivity. */
export const SENSITIVITY_ORDER: Record<PIISensitivity, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3
}

/** True when `level` reaches or exceeds `threshold` on the given order table. */
export function atLeast<T extends string>(order: Record<T, number>, level: T, threshold: T): boolean {
  return order[level] >= order[threshold]
}

/**
 * Whether `value` is one of the levels this vocabulary knows.
 *
 * The level does not always arrive typed. A workspace setting is stored data
 * — NULL or free text — and residency-guard.ts derives it from a Record
 * lookup that yields `undefined` for an unexpected key. `atLeast` compares
 * `order[level]`, which is undefined for such a value, so every comparison is
 * false. That reads as "no rule applies" rather than as an error, which is
 * why this check has to run before any comparison.
 */
export function isProtectionLevel(value: unknown): value is PIISensitivity {
  return typeof value === 'string' && Object.keys(SENSITIVITY_ORDER).includes(value)
}

/** Highest level in the list; `low` when the list is empty. */
export function maxSensitivity(levels: PIISensitivity[]): PIISensitivity {
  return levels.reduce<PIISensitivity>((highest, current) => {
    // A level this vocabulary does not know is the strictest case, not the
    // most permissive one. Comparing SENSITIVITY_ORDER[current] drops such a
    // value silently: it is undefined, and `undefined > 0` is false, so the
    // result stayed `low` -- the most permissive possible answer to "we do
    // not know how sensitive this is". classify() takes the workspace class
    // from the IPC boundary, where a stored NULL or free text reaches it, so
    // the case is not hypothetical.
    //
    // policy-engine.ts guards its own entry, but cannot see this one: `low`
    // is a VALID level, so the guard passes it and the `low` branch permits
    // every candidate. The hole therefore has to close here.
    //
    // `critical` rather than a throw: every caller is a guard, and a guard
    // that raises stops the request in a way the user cannot act on. Same
    // choice audio-residency.ts makes with UNDECLARED_LEVEL, for the same
    // reason -- a missing declaration must narrow, not widen.
    if (!isProtectionLevel(current)) return 'critical'
    return SENSITIVITY_ORDER[current] > SENSITIVITY_ORDER[highest] ? current : highest
  }, 'low')
}

/** Result of classifying one request. */
export interface Classification {
  /** Protection level driving the policy decision. */
  level: PIISensitivity
  /** Why this level — for the audit entry, never for the user-facing text. */
  reason: string
  /**
   * Hit counts per detector layer (I3). Carries where each finding was
   * replaced, which the category alone cannot express.
   */
  bySource: Record<DetectionSource, number>
}

/** One declarative rule. Rules are evaluated most-specific-first. */
export interface PolicyRule {
  id: string
  /** Rule applies from this level upward. */
  minSensitivity: PIISensitivity
  /** Residencies permitted at that level. */
  allowedResidency: Residency[]
}

/** A versioned rule set. The version travels into every audit entry. */
export interface PolicySet {
  version: string
  rules: PolicyRule[]
}

/** Outcome of evaluating a policy set against one classification. */
export interface PolicyDecision {
  /** Provider ids the router may choose from. Possibly empty. */
  allowed: string[]
  /** Id of the rule that narrowed the set, or null when none applied. */
  appliedRule: string | null
  policyVersion: string
}
