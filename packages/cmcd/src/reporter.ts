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

import { logger } from 'moqtail'
import { ResolvedCmcdConfig, resolveCmcdConfig } from './config'
import { encodeCmcdData } from './encode'
import { CMCD_VERSION, CmcdData, CmcdEvent, CmcdKey } from './keys'
import { CmcdTimelineRecord, ReceivedTimelineRecord, decodeTimelinePayload, encodeTimelinePayload } from './timeline'

/** Keys the reporter owns: supplied values would bypass sequencing or per-target derivation. */
export type CmcdReporterKey = 'e' | 'v' | 'sn' | 'sid' | 'bs' | 'bsd'

/** CMCD data a player may supply for a report. */
export type CmcdReportData = Omit<CmcdData, CmcdReporterKey>

/**
 * Player state sampled for each report: CMCD data plus the raw starvation history from which
 * the reporter derives the per-target `bs` and `bsd` keys.
 */
export interface CmcdPlayerSnapshot extends CmcdReportData {
  /** True while the player is rebuffering. */
  rebuffering?: boolean
  /**
   * Durations in ms of every completed starvation period since the session started, oldest
   * first. Must only grow: the reporter remembers how many it has already reported.
   */
  starvationDurationsMs?: readonly number[]
}

export interface CmcdReporterOptions {
  config: ResolvedCmcdConfig
  /** Returns the player's current state. Called once per report. */
  snapshot: () => CmcdPlayerSnapshot
  /** Receives each finished group: one Event Timeline JSON document per MOQT group. */
  sink: (groupId: bigint, payload: Uint8Array) => void
  /** Session id used when the config does not provide one. */
  sid?: string
  /** Wall clock in ms since the Unix epoch. Defaults to `Date.now`. */
  now?: () => number
  /** Called with every record created, including those of the `t` interval timer. */
  onReport?: (record: CmcdTimelineRecord) => void
  /**
   * Called when a timer-driven report or batch fails, e.g. `snapshot` or `sink` throws.
   * Defaults to logging it.
   */
  onError?: (error: unknown) => void
}

/**
 * Keys an event makes mandatory even when absent from `enabledKeys` (CTA-5004-B Table 1: the
 * `ec` and `sta` rows for `e` and `ps`, the `cen` row for `ce`, and `bg`, which tells whether
 * a `b` event entered or left the background).
 */
const EVENT_REQUIRED_KEYS: Partial<Record<CmcdEvent, CmcdKey>> = { b: 'bg', ce: 'cen', e: 'ec', ps: 'sta' }

/** Sent in every report whatever the config says: `e` (CTA-5004-B §2.2) and `v`. */
const ALWAYS_SENT_KEYS: ReadonlySet<CmcdKey> = new Set<CmcdKey>(['e', 'v'])

/**
 * Produces CMCD reports for one target (one `publishTracks` entry) of one playback session.
 *
 * Each report becomes an Event Timeline record. Without batching every record is published as
 * its own group; with `batchCount` and/or `batchInterval` records accumulate and a group is
 * published when either limit is reached first (draft-wilaw-moq-cmcd-event-timeline-00 §4.2, §4.3).
 * Group ids start at 0 and increase by one. Create a new reporter for a new session id so that
 * `sn` restarts at zero (CTA-5004-B `sn`).
 */
export class CmcdReporter {
  readonly #config: ResolvedCmcdConfig
  readonly #snapshot: () => CmcdPlayerSnapshot
  readonly #sink: (groupId: bigint, payload: Uint8Array) => void
  readonly #sid: string | undefined
  readonly #now: () => number
  readonly #onReport: ((record: CmcdTimelineRecord) => void) | undefined
  readonly #onError: (error: unknown) => void

  #groupId = 0n
  #sequenceNumber = 0
  #pending: CmcdTimelineRecord[] = []
  #intervalTimer: ReturnType<typeof setInterval> | undefined
  #batchTimer: ReturnType<typeof setTimeout> | undefined
  #reportedStarvations = 0
  #msdSent = false
  #stopped = false

  constructor(options: CmcdReporterOptions) {
    this.#config = options.config
    this.#snapshot = options.snapshot
    this.#sink = options.sink
    this.#sid = options.config.sid ?? options.sid
    this.#now = options.now ?? Date.now
    this.#onReport = options.onReport
    this.#onError = options.onError ?? ((error) => logger.error('cmcd/reporter', 'Timer-driven report failed:', error))
  }

  /** Session id reported in the `sid` key. */
  get sid(): string | undefined {
    return this.#sid
  }

  /** Number of reports created so far. */
  get reportCount(): number {
    return this.#sequenceNumber
  }

  /** Starts the `t` interval timer when the `t` event is enabled. */
  start(): void {
    if (this.#stopped || this.#intervalTimer !== undefined) return
    // resolveCmcdConfig sets intervalMs only when the `t` event is enabled.
    if (this.#config.intervalMs === undefined) return
    this.#intervalTimer = setInterval(() => {
      try {
        this.report('t')
      } catch (error) {
        this.#onError(error)
      }
    }, this.#config.intervalMs)
  }

  /**
   * Creates a report for `event` from the current snapshot merged with `extra`.
   * Returns the record, or `undefined` when the event is not enabled or the reporter is stopped.
   */
  report(event: CmcdEvent, extra: CmcdReportData = {}): CmcdTimelineRecord | undefined {
    if (this.#stopped || !this.#config.events.has(event)) return undefined

    const { rebuffering, starvationDurationsMs, ...state } = { ...this.#snapshot(), ...extra }
    const data: CmcdData = state
    // Derived here per target; a value slipped in untyped would skip the derivation.
    delete data.bs
    delete data.bsd

    const completed = starvationDurationsMs ?? []
    const newStarvations = completed.slice(this.#reportedStarvations)
    this.#reportedStarvations = completed.length
    if (rebuffering || newStarvations.length > 0) data.bs = true
    if (newStarvations.length > 0) data.bsd = newStarvations.map((value) => ({ value }))

    if (this.#msdSent) delete data.msd
    if (this.#sid !== undefined) data.sid = this.#sid
    data.e = event
    data.v = CMCD_VERSION
    data.sn = this.#sequenceNumber++

    const required = EVENT_REQUIRED_KEYS[event]
    const selected: CmcdData = {}
    for (const key of Object.keys(data) as CmcdKey[]) {
      if (this.#config.enabledKeys.has(key) || ALWAYS_SENT_KEYS.has(key) || key === required) {
        ;(selected as Record<string, unknown>)[key] = data[key]
      }
    }

    const encoded = encodeCmcdData(selected)
    if (encoded['msd'] !== undefined) this.#msdSent = true

    const record: CmcdTimelineRecord = { t: this.#now(), data: encoded }
    this.#pending.push(record)
    this.#onReport?.(record)
    this.#afterRecord()
    return record
  }

  /**
   * Publishes pending records as a group now, regardless of batching limits. When `sink`
   * throws, the records stay pending for the next flush and the error propagates.
   */
  flush(): void {
    if (this.#batchTimer !== undefined) {
      clearTimeout(this.#batchTimer)
      this.#batchTimer = undefined
    }
    if (this.#pending.length === 0) return
    this.#sink(this.#groupId, encodeTimelinePayload(this.#pending))
    this.#groupId++
    this.#pending = []
  }

  /** Stops timers and publishes any pending records. Further reports are ignored. */
  stop(): void {
    if (this.#stopped) return
    if (this.#intervalTimer !== undefined) {
      clearInterval(this.#intervalTimer)
      this.#intervalTimer = undefined
    }
    this.flush()
    this.#stopped = true
  }

  #afterRecord(): void {
    const { batchCount, batchIntervalMs } = this.#config
    if (batchCount === undefined && batchIntervalMs === undefined) {
      this.flush()
      return
    }
    if (batchCount !== undefined && this.#pending.length >= batchCount) {
      this.flush()
      return
    }
    if (batchIntervalMs !== undefined && this.#batchTimer === undefined) {
      this.#batchTimer = setTimeout(() => {
        this.#batchTimer = undefined
        try {
          this.flush()
        } catch (error) {
          this.#onError(error)
        }
      }, batchIntervalMs)
    }
  }
}

if (import.meta.vitest) {
  const { describe, it, expect, vi, beforeEach, afterEach } = import.meta.vitest

  function setup(
    rawConfig: unknown,
    snapshot: () => CmcdPlayerSnapshot = () => ({}),
    hooks: Pick<CmcdReporterOptions, 'onReport' | 'onError'> = {},
  ) {
    const groups: { groupId: bigint; records: ReceivedTimelineRecord[] }[] = []
    let clock = 1_000
    const reporter = new CmcdReporter({
      config: resolveCmcdConfig(rawConfig, { minIntervalMs: 1 }),
      snapshot,
      sink: (groupId, payload) => groups.push({ groupId, records: decodeTimelinePayload(payload) }),
      sid: 'generated-sid',
      now: () => clock++,
      ...hooks,
    })
    return { reporter, groups }
  }

  describe('CmcdReporter', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('publishes one group per record without batching and filters keys', () => {
      const { reporter, groups } = setup({ events: ['ps'], enabledKeys: ['sid', 'bl'] }, () => ({
        bl: [{ value: 1500 }],
        br: [{ value: 3000 }],
        sta: 'p',
      }))
      reporter.report('ps')
      reporter.report('ps')
      expect(groups.map((g) => g.groupId)).toEqual([0n, 1n])
      expect(groups[0]!.records).toEqual([
        { t: 1000, data: { bl: '(1500)', e: 'ps', sid: 'generated-sid', sta: 'p', v: 2 } },
      ])
    })

    it('ignores events that are not enabled', () => {
      const { reporter, groups } = setup({ events: ['ps'], enabledKeys: [] })
      expect(reporter.report('e')).toBeUndefined()
      expect(groups).toHaveLength(0)
    })

    it('emits t reports on the configured interval', () => {
      const { reporter, groups } = setup({ events: ['t'], interval: 5000, enabledKeys: ['sn'] })
      reporter.start()
      vi.advanceTimersByTime(15_000)
      expect(groups.map((g) => g.records[0]!.data)).toEqual([
        { e: 't', sn: 0, v: 2 },
        { e: 't', sn: 1, v: 2 },
        { e: 't', sn: 2, v: 2 },
      ])
      reporter.stop()
      vi.advanceTimersByTime(15_000)
      expect(groups).toHaveLength(3)
    })

    it('batches by count', () => {
      const { reporter, groups } = setup({ events: ['ps'], batchCount: 2, enabledKeys: [] })
      reporter.report('ps')
      expect(groups).toHaveLength(0)
      reporter.report('ps')
      reporter.report('ps')
      expect(groups).toHaveLength(1)
      expect(groups[0]!.records).toHaveLength(2)
      reporter.stop()
      expect(groups).toHaveLength(2)
      expect(groups[1]!.groupId).toBe(1n)
    })

    it('batches by interval, whichever limit comes first', () => {
      const { reporter, groups } = setup({ events: ['ps'], batchCount: 3, batchInterval: 60000, enabledKeys: [] })
      reporter.report('ps')
      vi.advanceTimersByTime(59_999)
      expect(groups).toHaveLength(0)
      vi.advanceTimersByTime(1)
      expect(groups).toHaveLength(1)
      reporter.report('ps')
      reporter.report('ps')
      reporter.report('ps')
      expect(groups).toHaveLength(2)
      expect(groups[1]!.records).toHaveLength(3)
    })

    it('derives bs and bsd per target and sends msd once', () => {
      let snap: CmcdPlayerSnapshot = { msd: 850, starvationDurationsMs: [], rebuffering: false }
      const { reporter, groups } = setup({ events: ['t'], enabledKeys: ['bs', 'bsd', 'msd'] }, () => snap)
      reporter.report('t')
      snap = { msd: 850, starvationDurationsMs: [], rebuffering: true }
      reporter.report('t')
      snap = { msd: 850, starvationDurationsMs: [400], rebuffering: false }
      reporter.report('t')
      reporter.report('t')
      expect(groups.map((g) => g.records[0]!.data)).toEqual([
        { e: 't', msd: 850, v: 2 },
        { bs: true, e: 't', v: 2 },
        { bs: true, bsd: '(400)', e: 't', v: 2 },
        { e: 't', v: 2 },
      ])
    })

    it('adds keys required by the event and prefers the configured sid', () => {
      const { reporter, groups } = setup({ events: ['ps', 'e'], enabledKeys: ['sid'], sid: 'from-config' }, () => ({
        sta: 'a',
      }))
      reporter.report('ps')
      reporter.report('e', { ec: [{ value: 'MEDIA_ERR_DECODE' }] })
      expect(groups.map((g) => g.records[0]!.data)).toEqual([
        { e: 'ps', sid: 'from-config', sta: 'a', v: 2 },
        { e: 'e', ec: '("MEDIA_ERR_DECODE")', sid: 'from-config', v: 2 },
      ])
    })

    it('ignores keys the reporter owns and always sends e and v', () => {
      const snapshot = () => ({ bs: true, bsd: [{ value: 9 }], sn: 99, e: 'm' }) as CmcdPlayerSnapshot
      const { reporter, groups } = setup({ events: ['ps'], enabledKeys: ['bs', 'bsd', 'sn'] }, snapshot)
      reporter.report('ps')
      expect(groups[0]!.records[0]!.data).toEqual({ e: 'ps', sn: 0, v: 2 })
    })

    it('stops cleanly: pending batch flushed, timers cleared, later reports ignored', () => {
      const { reporter, groups } = setup({ events: ['t', 'ps'], interval: 1000, batchInterval: 60000, enabledKeys: [] })
      reporter.start()
      reporter.start()
      vi.advanceTimersByTime(1000)
      reporter.stop()
      expect(groups).toHaveLength(1)
      expect(groups[0]!.records).toHaveLength(1)
      expect(reporter.report('ps')).toBeUndefined()
      vi.advanceTimersByTime(120_000)
      expect(groups).toHaveLength(1)
    })

    it('hands every record to onReport, timer reports included', () => {
      const seen: string[] = []
      const { reporter } = setup({ events: ['t', 'ps'], interval: 1000, enabledKeys: [] }, undefined, {
        onReport: (record) => seen.push(String(record.data['e'])),
      })
      reporter.start()
      reporter.report('ps')
      vi.advanceTimersByTime(1000)
      expect(seen).toEqual(['ps', 't'])
      reporter.stop()
    })

    it('passes a failing timer report to onError and keeps the timer running', () => {
      const errors: unknown[] = []
      let fail = true
      const { reporter, groups } = setup(
        { events: ['t'], interval: 1000, enabledKeys: [] },
        () => {
          if (fail) throw new Error('snapshot broke')
          return {}
        },
        { onError: (error) => errors.push(error) },
      )
      reporter.start()
      vi.advanceTimersByTime(1000)
      fail = false
      vi.advanceTimersByTime(1000)
      expect(errors).toHaveLength(1)
      expect(groups).toHaveLength(1)
      reporter.stop()
    })

    it('keeps a batch whose sink throws and passes the error to onError', () => {
      const errors: unknown[] = []
      const sent: { groupId: bigint; records: number }[] = []
      let fail = true
      const reporter = new CmcdReporter({
        config: resolveCmcdConfig({ events: ['ps'], batchInterval: 1000, enabledKeys: [] }),
        snapshot: () => ({}),
        sink: (groupId, payload) => {
          if (fail) throw new Error('track closed')
          sent.push({ groupId, records: decodeTimelinePayload(payload).length })
        },
        onError: (error) => errors.push(error),
      })
      reporter.report('ps')
      vi.advanceTimersByTime(1000)
      expect(errors).toHaveLength(1)

      fail = false
      reporter.report('ps')
      vi.advanceTimersByTime(1000)
      // Nothing lost, and the failed attempt did not use up a group id.
      expect(sent).toEqual([{ groupId: 0n, records: 2 }])
    })
  })
}
