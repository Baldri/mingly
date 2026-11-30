import { describe, it, expect } from 'vitest'
import { evaluate, DEFAULT_POLICY } from '../../src/main/policy/policy-engine'
import type { RegistryEntry } from '../../src/main/routing/provider-registry'
import type { Classification } from '../../src/main/policy/policy-types'
import { classify } from '../../src/main/policy/sensitivity-classifier'
import type { Residency } from '../../src/shared/provider-types'

function candidate(id: string, residency: Residency): RegistryEntry {
  return {
    config: {
      id,
      name: id,
      type: 'custom',
      apiKeyRequired: true,
      supportsStreaming: true,
      models: []
    },
    origin: {
      residency,
      operator: 'test',
      weightsLicense: 'open',
      hostingMode: 'rented',
      dpaStatus: 'signed'
    },
    capabilities: { code: 0.5, creative: 0.5, analysis: 0.5, conversation: 0.5 }
  }
}

function classification(level: Classification['level']): Classification {
  return {
    level,
    reason: 'test',
    bySource: { regex: 0, ner: 0, swiss: 0, custom: 0 }
  }
}

const CANDIDATES = [
  candidate('infomaniak', 'CH'),
  candidate('anthropic', 'US'),
  candidate('tenant', 'unknown')
]

describe('evaluate', () => {
  it('restricts a high-sensitivity request to Swiss endpoints', () => {
    const decision = evaluate(DEFAULT_POLICY, classification('high'), CANDIDATES)
    expect(decision.allowed).toEqual(['infomaniak'])
  })

  it('restricts a critical request to Swiss endpoints too', () => {
    const decision = evaluate(DEFAULT_POLICY, classification('critical'), CANDIDATES)
    expect(decision.allowed).toEqual(['infomaniak'])
  })

  it('excludes unknown residency above the lowest level (I2)', () => {
    const decision = evaluate(DEFAULT_POLICY, classification('medium'), CANDIDATES)
    expect(decision.allowed).not.toContain('tenant')
  })

  it('permits every verified residency at the lowest level', () => {
    const decision = evaluate(DEFAULT_POLICY, classification('low'), CANDIDATES)
    expect(decision.allowed).toContain('infomaniak')
    expect(decision.allowed).toContain('anthropic')
  })

  it('permits an unverified tenant endpoint only at the lowest level', () => {
    const lowDecision = evaluate(DEFAULT_POLICY, classification('low'), CANDIDATES)
    expect(lowDecision.allowed).toContain('tenant')
    expect(lowDecision.appliedRule).toBe(null)

    const mediumDecision = evaluate(DEFAULT_POLICY, classification('medium'), CANDIDATES)
    expect(mediumDecision.allowed).not.toContain('tenant')
  })

  it('names the rule that applied', () => {
    const decision = evaluate(DEFAULT_POLICY, classification('high'), CANDIDATES)
    expect(decision.appliedRule).toBe('sensitive-stays-ch')
  })

  it('carries the policy version into the decision', () => {
    const decision = evaluate(DEFAULT_POLICY, classification('low'), CANDIDATES)
    expect(decision.policyVersion).toBe(DEFAULT_POLICY.version)
  })

  it('returns an empty set rather than falling back when nothing qualifies', () => {
    const decision = evaluate(DEFAULT_POLICY, classification('critical'), [
      candidate('anthropic', 'US')
    ])
    expect(decision.allowed).toEqual([])
  })
})

describe('on-device execution', () => {
  const ON_DEVICE = candidate('ollama', 'on-device')

  it('permits on-device execution for the most sensitive requests', () => {
    // Running on the user's own machine is the strictest case, not a special
    // case: nothing leaves the device. A rule that keeps sensitive data in
    // Switzerland must not exclude it.
    const decision = evaluate(DEFAULT_POLICY, classification('critical'), [
      ON_DEVICE,
      candidate('anthropic', 'US')
    ])

    expect(decision.allowed).toEqual(['ollama'])
  })

  it('still permits on-device execution at medium sensitivity', () => {
    const decision = evaluate(DEFAULT_POLICY, classification('medium'), [
      ON_DEVICE,
      candidate('anthropic', 'US'),
      candidate('tenant', 'unknown')
    ])

    expect(decision.allowed).toContain('ollama')
    expect(decision.allowed).not.toContain('tenant')
  })
})

describe('a level the policy core does not know', () => {
  /**
   * The protection level does not always arrive typed. A workspace setting is
   * stored data — NULL or free text — and residency-guard.ts derives the level
   * from a Record lookup that yields `undefined` for an unexpected key. Before
   * this guard, such a value matched no rule, and the `!rule` branch handed
   * back every candidate: the strictest case became the most permissive one.
   *
   * audio-residency.ts measured exactly that on 2026-10-25 and defended
   * against it AT ITS OWN CALL SITE. The other two callers of evaluate() have
   * no such check, so the defence belonged in the core, which every path has
   * to pass.
   *
   * The casts are deliberate: these values cannot occur in typed code, which
   * is the point — they arrive from storage and from Record lookups. Written
   * as `as unknown as` rather than `any`, which CLAUDE.md rules out.
   */
  function withLevel(level: unknown): Classification {
    return {
      level: level as Classification['level'],
      reason: 'test',
      bySource: { regex: 0, ner: 0, swiss: 0, custom: 0 }
    }
  }

  it.each([
    ['an uppercase level', 'CRITICAL'],
    ['free text', 'foo'],
    ['an empty string', ''],
    ['undefined', undefined],
    ['null', null]
  ])('permits nothing for %s', (_label, level) => {
    const decision = evaluate(DEFAULT_POLICY, withLevel(level), CANDIDATES)
    expect(decision.allowed).toEqual([])
    expect(decision.appliedRule).toBe(null)
    expect(decision.policyVersion).toBe(DEFAULT_POLICY.version)
  })

  it('still permits every candidate at the valid lowest level', () => {
    // The guard must not narrow `low`. Permitting an unverified tenant
    // endpoint there is deliberate and pinned above; this test fails if the
    // fix for the unknown case swallows the known one with it.
    const decision = evaluate(DEFAULT_POLICY, classification('low'), CANDIDATES)
    expect(decision.allowed).toEqual(['infomaniak', 'anthropic', 'tenant'])
    expect(decision.appliedRule).toBe(null)
  })
})

describe('an unknown workspace class reaching the policy through classify', () => {
  /**
   * The end of the path the guard in evaluate() cannot see. classify() takes
   * the workspace class from the IPC boundary and runs it through
   * maxSensitivity, which used to drop an unknown value and return `low` --
   * a VALID level, so evaluate()'s own check passes it through and the `low`
   * branch permits every candidate. The hole therefore closed one layer up.
   */
  const FROM_STORAGE = 'WORKSPACE_CLASS_FROM_STORAGE' as unknown as Classification['level']

  it('restricts to Swiss endpoints instead of permitting everything', () => {
    const classified = classify([], FROM_STORAGE)
    expect(classified.level).toBe('critical')

    const decision = evaluate(DEFAULT_POLICY, classified, CANDIDATES)
    expect(decision.allowed).toEqual(['infomaniak'])
    expect(decision.appliedRule).toBe('sensitive-stays-ch')
  })

  it('carries the offending value into the reason, for the audit entry', () => {
    expect(classify([], FROM_STORAGE).reason).toContain('WORKSPACE_CLASS_FROM_STORAGE')
  })
})

describe('the shipped rule set is well formed', () => {
  /**
   * A guard for the half of the fail-open that evaluate() deliberately leaves
   * unchecked -- see the DEBT marker there. `atLeast` compares
   * SENSITIVITY_ORDER[threshold]; a threshold outside the vocabulary is
   * undefined, so every comparison is false and the rule silently never
   * fires. A typo in the strictest rule does not raise, it DROPS that rule,
   * and the decision falls through to the `!rule` branch, which permits every
   * candidate.
   *
   * TypeScript catches that in DEFAULT_POLICY today -- but only while the rule
   * set stays a literal in typed code, and only while nobody widens the
   * field. These assertions hold either way, and they fail at test time rather
   * than in a routing decision nobody reads.
   *
   * The two vocabularies below are written out here rather than imported from
   * the modules under test: an expectation taken from the subject cannot
   * contradict it. `Record<T, true>` keeps them complete anyway -- tsc fails
   * in THIS file if a union member is added or removed, so the list cannot
   * drift the way a handcopied one does.
   */
  const KNOWN_LEVELS: Record<Classification['level'], true> = {
    low: true,
    medium: true,
    high: true,
    critical: true
  }

  const KNOWN_RESIDENCIES: Record<Residency, true> = {
    CH: true,
    EU: true,
    US: true,
    'on-device': true,
    unknown: true
  }

  it('declares every rule threshold in the level vocabulary', () => {
    // Positive control for the three assertions below: an empty rule set
    // would satisfy all of them by having nothing to check.
    expect(DEFAULT_POLICY.rules.length).toBeGreaterThan(0)

    for (const rule of DEFAULT_POLICY.rules) {
      expect(Object.keys(KNOWN_LEVELS), `rule "${rule.id}" threshold`).toContain(rule.minSensitivity)
    }
  })

  it('declares every permitted residency in the residency vocabulary', () => {
    for (const rule of DEFAULT_POLICY.rules) {
      expect(rule.allowedResidency.length, `rule "${rule.id}" permits nothing`).toBeGreaterThan(0)

      for (const residency of rule.allowedResidency) {
        expect(Object.keys(KNOWN_RESIDENCIES), `rule "${rule.id}" residency`).toContain(residency)
      }
    }
  })

  it('gives no two rules the same threshold', () => {
    // evaluate() resolves a tie by list order and says so in its own comment:
    // such a rule set is an authoring error, not a case it arbitrates
    // meaningfully. So the shipped set must not contain one.
    const thresholds = DEFAULT_POLICY.rules.map((rule) => rule.minSensitivity)

    expect(new Set(thresholds).size).toBe(thresholds.length)
  })

  it('gives every rule a distinct id, because the id is what the audit entry carries', () => {
    // Two rules under one id make `appliedRule` ambiguous after the fact --
    // the audit entry would name a rule without identifying it.
    const ids = DEFAULT_POLICY.rules.map((rule) => rule.id)

    expect(new Set(ids).size).toBe(ids.length)
  })
})
