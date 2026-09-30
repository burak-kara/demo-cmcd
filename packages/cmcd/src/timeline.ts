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

import { CmcdJsonValue } from './encode'

/**
 * One MSF Event Timeline record carrying CMCD data (draft-ietf-moq-msf-01 §8.1,
 * draft-wilaw-moq-cmcd-event-timeline-00 §4.2). `t` is the wall-clock index in ms since the
 * Unix epoch and holds the CMCD `ts` value.
 */
export interface CmcdTimelineRecord {
  t: number
  data: Record<string, CmcdJsonValue>
}

/** A record as received: its `data` is untrusted until {@link decodeCmcdData} validates it. */
export interface ReceivedTimelineRecord {
  t: number
  data: Record<string, unknown>
}

/**
 * Serializes the records of one group as an Event Timeline JSON document (an array of records).
 *
 * The index key is `t`, as draft-ietf-moq-msf-01 §8.1 requires. The two specs conflict:
 * draft-wilaw-moq-cmcd-event-timeline-00 §4.2 says `T` MUST be used. Receivers accept both
 * (see {@link decodeTimelinePayload}).
 */
export function encodeTimelinePayload(records: CmcdTimelineRecord[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(records.map((r) => ({ t: r.t, data: r.data }))))
}

/**
 * Parses an Event Timeline JSON document. Accepts an array of records or a single record,
 * and a `t` or `T` wall-clock index. Items that are not objects, whose index is not a
 * non-negative integer (ms since the Unix epoch), or without a `data` object are skipped.
 * Throws only when the payload is not JSON.
 */
export function decodeTimelinePayload(payload: Uint8Array): ReceivedTimelineRecord[] {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(payload))
  const items = Array.isArray(parsed) ? parsed : [parsed]
  const records: ReceivedTimelineRecord[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const t = rec['t'] ?? rec['T']
    const data = rec['data']
    if (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 0) continue
    if (typeof data !== 'object' || data === null || Array.isArray(data)) continue
    records.push({ t, data: data as Record<string, unknown> })
  }
  return records
}

if (import.meta.vitest) {
  const { describe, it, expect } = import.meta.vitest

  describe('Event Timeline payload', () => {
    it('round-trips records', () => {
      const records = [
        { t: 1756885678361, data: { e: 't', v: 2 } },
        { t: 1756885678999, data: { e: 'ps', sta: 'p', v: 2 } },
      ]
      expect(decodeTimelinePayload(encodeTimelinePayload(records))).toEqual(records)
    })

    it('accepts the draft §4.2.1 example (uppercase T, single record)', () => {
      const payload = new TextEncoder().encode(
        JSON.stringify({ T: 1756885678361, data: { bl: 4068, e: 't', sta: 'p', v: 2 } }),
      )
      expect(decodeTimelinePayload(payload)).toEqual([{ t: 1756885678361, data: { bl: 4068, e: 't', sta: 'p', v: 2 } }])
    })

    it('skips malformed records and throws on non-JSON', () => {
      const payload = new TextEncoder().encode(
        JSON.stringify([
          { data: {} },
          { t: 1, data: [] },
          3,
          { t: -1, data: {} },
          { t: 1.5, data: {} },
          { t: 2, data: {} },
        ]),
      )
      expect(decodeTimelinePayload(payload)).toEqual([{ t: 2, data: {} }])
      expect(() => decodeTimelinePayload(new TextEncoder().encode('not json'))).toThrow()
    })
  })
}
