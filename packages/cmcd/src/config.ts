/**
 * Copyright 2026 The MOQtail Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { CMCD_MAX_STRING_LENGTH, CmcdEvent, CmcdKey, isCmcdEvent, isCmcdKey } from './keys'

/** Raw `cmcdConfig` catalog field (draft-wilaw-moq-cmcd-event-timeline-00 §4.3). */
export interface CmcdConfig {
  events: string[]
  /** Interval between `t` reports, in ms. */
  interval?: number
  enabledKeys: string[]
  sid?: string
  batchCount?: number
  /** Longest a report waits for its batch, in ms. */
  batchInterval?: number
}

/** Type-only brand: a hand-built object is not a {@link ResolvedCmcdConfig}, so its checks cannot be skipped. */
declare const resolvedBrand: unique symbol

/** Validated `cmcdConfig`, ready for a {@link CmcdReporter}. Only {@link resolveCmcdConfig} builds one. */
export interface ResolvedCmcdConfig {
  readonly [resolvedBrand]: true
  readonly events: ReadonlySet<CmcdEvent>
  /** Interval between `t` reports in ms; set only when `t` is enabled. */
  readonly intervalMs?: number
  /** Keys to report, always including the mandatory `v` and `e`. */
  readonly enabledKeys: ReadonlySet<CmcdKey>
  readonly sid?: string
  readonly batchCount?: number
  readonly batchIntervalMs?: number
  /** Non-fatal problems found while resolving (ignored keys, clamped values). */
  readonly warnings: readonly string[]
}

/** CTA-5004-B Table 1 `t` event: default interval when none is configured. */
export const CMCD_DEFAULT_INTERVAL_MS = 30_000

/**
 * Lowest `t` interval accepted. The draft says intervals below 5000 ms SHOULD NOT be used and
 * that clients SHOULD coerce low values up (draft-wilaw-moq-cmcd-event-timeline-00 §4.3, §6).
 */
export const CMCD_MIN_INTERVAL_MS = 5_000

/**
 * Keys reported regardless of `enabledKeys`. The draft exempts only `v`, but CTA-5004-B §2.2
 * requires `e` on every Event Mode report and §5 item 3 discourages letting mandatory keys
 * be disabled.
 */
const MANDATORY_KEYS: readonly CmcdKey[] = ['e', 'v']

export interface ResolveCmcdConfigOptions {
  /**
   * Replaces {@link CMCD_MIN_INTERVAL_MS}, e.g. to lower it in tests. Intervals below it are
   * raised to it. At least 1 ms.
   */
  minIntervalMs?: number
}

function isPositiveInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0
}

/**
 * Validates a raw `cmcdConfig` object. Structural errors throw: not an object, `events`
 * missing, empty or without a supported event, `enabledKeys` missing. Everything else is
 * repaired and reported in `warnings`. An `interval` of 0, which CTA-5004-B Table 1 reads as
 * "off", is treated as invalid and replaced by the default: disable `t` to stop the reports.
 */
export function resolveCmcdConfig(raw: unknown, options: ResolveCmcdConfigOptions = {}): ResolvedCmcdConfig {
  if (typeof raw !== 'object' || raw === null) throw new Error('cmcdConfig must be an object')
  const cfg = raw as Record<string, unknown>
  const warnings: string[] = []

  if (!Array.isArray(cfg['events']) || cfg['events'].length === 0) {
    throw new Error('cmcdConfig.events must be a non-empty array')
  }
  const events = new Set<CmcdEvent>()
  for (const token of cfg['events']) {
    if (typeof token === 'string' && isCmcdEvent(token)) events.add(token)
    else warnings.push(`ignoring unsupported event ${JSON.stringify(token)}`)
  }
  if (events.size === 0) throw new Error('cmcdConfig.events contains no supported event')

  if (!Array.isArray(cfg['enabledKeys'])) throw new Error('cmcdConfig.enabledKeys must be an array')
  const enabledKeys = new Set<CmcdKey>(MANDATORY_KEYS)
  for (const key of cfg['enabledKeys']) {
    if (typeof key === 'string' && isCmcdKey(key)) enabledKeys.add(key)
    else warnings.push(`ignoring key ${JSON.stringify(key)}: not allowed in Event Timeline reports`)
  }

  type Draft = Omit<ResolvedCmcdConfig, typeof resolvedBrand>
  const resolved: { -readonly [K in keyof Draft]: Draft[K] } = {
    events,
    enabledKeys,
    warnings,
  }

  const interval = cfg['interval']
  if (events.has('t')) {
    const minIntervalMs = Math.max(options.minIntervalMs ?? CMCD_MIN_INTERVAL_MS, 1)
    if (interval === undefined) {
      resolved.intervalMs = CMCD_DEFAULT_INTERVAL_MS
    } else if (!isPositiveInteger(interval)) {
      warnings.push(`invalid interval ${JSON.stringify(interval)}, using ${CMCD_DEFAULT_INTERVAL_MS} ms`)
      resolved.intervalMs = CMCD_DEFAULT_INTERVAL_MS
    } else if (interval < minIntervalMs) {
      warnings.push(`interval ${interval} ms coerced to ${minIntervalMs} ms`)
      resolved.intervalMs = minIntervalMs
    } else {
      resolved.intervalMs = interval
    }
  } else if (interval !== undefined) {
    warnings.push("ignoring interval: 't' event not enabled")
  }

  const sid = cfg['sid']
  if (sid !== undefined) {
    if (!enabledKeys.has('sid')) {
      warnings.push("ignoring sid: 'sid' key not enabled")
    } else if (typeof sid !== 'string' || sid.length === 0 || sid.length > CMCD_MAX_STRING_LENGTH.sid!) {
      warnings.push('ignoring invalid sid, a session id will be generated')
    } else {
      resolved.sid = sid
    }
  }

  const batchCount = cfg['batchCount']
  if (batchCount !== undefined) {
    if (isPositiveInteger(batchCount)) resolved.batchCount = batchCount
    else warnings.push(`ignoring invalid batchCount ${JSON.stringify(batchCount)}`)
  }
  const batchInterval = cfg['batchInterval']
  if (batchInterval !== undefined) {
    if (isPositiveInteger(batchInterval)) resolved.batchIntervalMs = batchInterval
    else warnings.push(`ignoring invalid batchInterval ${JSON.stringify(batchInterval)}`)
  }

  return resolved as ResolvedCmcdConfig
}

if (import.meta.vitest) {
  const { describe, it, expect } = import.meta.vitest

  describe('resolveCmcdConfig', () => {
    it('resolves the draft §4.3 example', () => {
      const cfg = resolveCmcdConfig({
        events: ['t', 'ps'],
        interval: 30000,
        enabledKeys: ['sid', 'bl', 'br', 'sta', 'bsa'],
        sid: '6e2fb550-c457-11e9-bb97-0800200c9a66',
      })
      expect([...cfg.events]).toEqual(['t', 'ps'])
      expect(cfg.intervalMs).toBe(30000)
      expect([...cfg.enabledKeys].sort()).toEqual(['bl', 'br', 'bsa', 'e', 'sid', 'sta', 'v'])
      expect(cfg.sid).toBe('6e2fb550-c457-11e9-bb97-0800200c9a66')
      expect(cfg.warnings).toEqual([])
    })

    it('ignores keys that are not allowed, such as the event token in the draft §5 example', () => {
      const cfg = resolveCmcdConfig({ events: ['ps'], batchInterval: 60000, enabledKeys: ['sid', 'ps', 'ttfb'] })
      expect(cfg.enabledKeys.has('sid')).toBe(true)
      expect(cfg.batchIntervalMs).toBe(60000)
      expect(cfg.warnings).toHaveLength(2)
    })

    it('defaults and clamps the interval', () => {
      expect(resolveCmcdConfig({ events: ['t'], enabledKeys: [] }).intervalMs).toBe(CMCD_DEFAULT_INTERVAL_MS)
      const low = resolveCmcdConfig({ events: ['t'], interval: 1, enabledKeys: [] })
      expect(low.intervalMs).toBe(CMCD_MIN_INTERVAL_MS)
      expect(low.warnings[0]).toMatch(/coerced/)
      expect(
        resolveCmcdConfig({ events: ['t'], interval: 1, enabledKeys: [] }, { minIntervalMs: 1000 }).intervalMs,
      ).toBe(1000)
    })

    it('ignores an interval without the t event and a sid without the sid key', () => {
      const cfg = resolveCmcdConfig({ events: ['e'], interval: 10000, sid: 'abc', enabledKeys: ['ec'] })
      expect(cfg.intervalMs).toBeUndefined()
      expect(cfg.sid).toBeUndefined()
      expect(cfg.warnings).toHaveLength(2)
    })

    it('drops HTTP-only event tokens', () => {
      const cfg = resolveCmcdConfig({ events: ['rr', 'h', 'e'], enabledKeys: [] })
      expect([...cfg.events]).toEqual(['e'])
    })

    it('throws on structural errors', () => {
      expect(() => resolveCmcdConfig(null)).toThrow()
      expect(() => resolveCmcdConfig({ events: [], enabledKeys: [] })).toThrow()
      expect(() => resolveCmcdConfig({ events: ['rr'], enabledKeys: [] })).toThrow()
      expect(() => resolveCmcdConfig({ events: ['t'] })).toThrow()
    })
  })
}
