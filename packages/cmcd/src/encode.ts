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

import {
  CMCD_KEY_TYPES,
  CMCD_MAX_STRING_LENGTH,
  CmcdData,
  CmcdKey,
  CmcdListItem,
  isCmcdKey,
  isCmcdObjectType,
  isCmcdToken,
} from './keys'

/** JSON value of one key in an Event Timeline record's `data` object. */
export type CmcdJsonValue = string | number | boolean

/** Keys rounded to the nearest 100 (CTA-5004-B Table 1: MUST for `mtp` kbps, SHOULD for `bl`/`tbl` ms). */
const ROUND_TO_100: ReadonlySet<CmcdKey> = new Set<CmcdKey>(['bl', 'tbl', 'mtp'])

function roundInteger(key: CmcdKey, value: number): number {
  return ROUND_TO_100.has(key) ? Math.round(value / 100) * 100 : Math.round(value)
}

function quoteString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** Characters an SFV string may hold: printable ASCII (RFC 8941 §3.3.3). */
const SFV_STRING_CHARS = /^[\x20-\x7e]*$/

/** An SFV decimal (RFC 8941 §3.3.2 shape): optional minus, digits, optional fraction. No exponent or hex. */
const SFV_DECIMAL = /^-?\d+(\.\d+)?$/

/** An SFV integer (RFC 8941 §3.3.1): optional minus, then 1 to 15 digits. */
const SFV_INTEGER = /^-?\d{1,15}$/

/** Largest magnitude of an SFV integer (RFC 8941 §3.3.1). */
const SFV_INTEGER_MAX = 999_999_999_999_999

function isSfvInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= SFV_INTEGER_MAX
}

/**
 * Serializes an inner list as a Structured Field Value (RFC 8941), e.g. `(5000;v 320;a)`.
 * Integer items are rounded per key; string items are quoted and escaped.
 */
export function formatInnerList(key: CmcdKey, items: CmcdListItem<number | string>[]): string {
  const parts = items.map((item) => {
    const value = typeof item.value === 'number' ? String(roundInteger(key, item.value)) : quoteString(item.value)
    return item.type ? `${value};${item.type}` : value
  })
  return `(${parts.join(' ')})`
}

/** Splits an inner list body on spaces that are outside quoted strings. */
function splitListMembers(body: string): string[] | undefined {
  const members: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (inQuotes) {
      current += ch
      if (ch === '\\') {
        current += body[++i] ?? ''
      } else if (ch === '"') {
        inQuotes = false
      }
    } else if (ch === '"') {
      inQuotes = true
      current += ch
    } else if (ch === ' ') {
      if (current) members.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (inQuotes) return undefined
  if (current) members.push(current)
  return members
}

function unquote(raw: string): string | undefined {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return undefined
  return raw.slice(1, -1).replace(/\\(["\\])/g, '$1')
}

/**
 * Parses an SFV inner list such as `(5000;v 320;a)`. Returns `undefined` when the value
 * does not match the expected item kind, so callers can ignore it (CTA-5004-B §6 item 4).
 */
export function parseInnerList(raw: string, kind: 'integer'): CmcdListItem<number>[] | undefined
export function parseInnerList(raw: string, kind: 'string'): CmcdListItem<string>[] | undefined
export function parseInnerList(
  raw: string,
  kind: 'integer' | 'string',
): CmcdListItem<number>[] | CmcdListItem<string>[] | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return undefined
  const members = splitListMembers(trimmed.slice(1, -1))
  if (!members) return undefined
  const items: CmcdListItem<number | string>[] = []
  for (const member of members) {
    // Parameters follow the bare item; only an object-type parameter is meaningful here.
    const quoteEnd = member.startsWith('"') ? member.lastIndexOf('"') : -1
    const paramStart = member.indexOf(';', quoteEnd + 1)
    const bare = paramStart === -1 ? member : member.slice(0, paramStart)
    const params = paramStart === -1 ? [] : member.slice(paramStart + 1).split(';')
    const type = params.map((p) => p.split('=')[0]!).find(isCmcdObjectType)
    let value: number | string | undefined
    if (kind === 'integer') {
      value = SFV_INTEGER.test(bare) ? Number(bare) : undefined
    } else {
      value = unquote(bare)
    }
    if (value === undefined) return undefined
    items.push(type ? { value, type } : { value })
  }
  return items as CmcdListItem<number>[] | CmcdListItem<string>[]
}

/**
 * Encodes typed CMCD data into an Event Timeline `data` object.
 *
 * Values are typed JSON (integers as numbers, booleans as `true`, tokens and strings as JSON
 * strings, inner lists as SFV strings), following the record example in
 * draft-wilaw-moq-cmcd-event-timeline-00 §4.2.1. Its prose says the value "is always a
 * string"; the example contradicts it, and {@link decodeCmcdData} accepts both forms. Keys are emitted in alphabetical order
 * (CTA-5004-B §4.1 item 10). Invalid values are dropped; `false` booleans and `pr=1` are
 * omitted as the key definitions recommend.
 */
export function encodeCmcdData(data: CmcdData): Record<string, CmcdJsonValue> {
  const out: Record<string, CmcdJsonValue> = {}
  const keys = (Object.keys(data) as string[]).filter(isCmcdKey).sort()
  for (const key of keys) {
    const value = data[key]
    if (value === undefined || value === null) continue
    const encoded = encodeValue(key, value)
    if (encoded !== undefined) out[key] = encoded
  }
  return out
}

function encodeValue(key: CmcdKey, value: unknown): CmcdJsonValue | undefined {
  switch (CMCD_KEY_TYPES[key]) {
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
      const rounded = roundInteger(key, value)
      return isSfvInteger(rounded) ? rounded : undefined
    }
    case 'decimal': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
      const rounded = Math.round(value * 1000) / 1000
      return key === 'pr' && rounded === 1 ? undefined : rounded
    }
    case 'boolean':
      return value === true ? true : undefined
    case 'token':
      return typeof value === 'string' && isCmcdToken(key, value) ? value : undefined
    case 'string': {
      if (typeof value !== 'string') return undefined
      const max = CMCD_MAX_STRING_LENGTH[key]
      return max !== undefined && value.length > max ? undefined : value
    }
    case 'integerList':
    case 'stringList': {
      if (!Array.isArray(value) || value.length === 0) return undefined
      const itemKind = CMCD_KEY_TYPES[key] === 'integerList' ? 'number' : 'string'
      const valid = value.every(
        (item: CmcdListItem<unknown>) =>
          typeof item === 'object' &&
          item !== null &&
          typeof item.value === itemKind &&
          (itemKind === 'string'
            ? SFV_STRING_CHARS.test(item.value as string)
            : isSfvInteger(roundInteger(key, item.value as number))),
      )
      return valid ? formatInnerList(key, value as CmcdListItem<number | string>[]) : undefined
    }
  }
}

/**
 * Decodes an Event Timeline `data` object into typed CMCD data.
 *
 * Accepts both typed JSON and the all-strings form (draft-wilaw-moq-cmcd-event-timeline-00
 * §4.2.1 prose). Unknown keys and invalid values are ignored without affecting other keys
 * (CTA-5004-B §6 items 3 and 4).
 */
export function decodeCmcdData(raw: Record<string, unknown>): CmcdData {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!isCmcdKey(key)) continue
    const decoded = decodeValue(key, value)
    if (decoded !== undefined) out[key] = decoded
  }
  return out as CmcdData
}

function decodeValue(key: CmcdKey, value: unknown): unknown {
  switch (CMCD_KEY_TYPES[key]) {
    case 'integer': {
      const n = typeof value === 'string' && SFV_INTEGER.test(value) ? Number(value) : value
      return isSfvInteger(n) ? n : undefined
    }
    case 'decimal': {
      const n = typeof value === 'string' && SFV_DECIMAL.test(value) ? Number(value) : value
      return typeof n === 'number' && Number.isFinite(n) ? n : undefined
    }
    case 'boolean':
      if (value === true || value === '?1') return true
      if (value === false || value === '?0') return false
      return undefined
    case 'token':
      return typeof value === 'string' && isCmcdToken(key, value) ? value : undefined
    case 'string': {
      if (typeof value !== 'string') return undefined
      const s = unquote(value) ?? value
      const max = CMCD_MAX_STRING_LENGTH[key]
      return max !== undefined && s.length > max ? undefined : s
    }
    case 'integerList':
      if (typeof value === 'number') return isSfvInteger(value) ? [{ value }] : undefined
      return typeof value === 'string' ? parseInnerList(value, 'integer') : undefined
    case 'stringList':
      return typeof value === 'string' ? parseInnerList(value, 'string') : undefined
  }
}

/** Sums the values of an inner list, optionally restricted to one object type. */
export function sumListValues(items: CmcdListItem<number>[] | undefined, type?: string): number | undefined {
  if (!items || items.length === 0) return undefined
  const selected = type ? items.filter((i) => i.type === type) : items
  if (selected.length === 0) return undefined
  return selected.reduce((sum, i) => sum + i.value, 0)
}

if (import.meta.vitest) {
  const { describe, it, expect } = import.meta.vitest

  describe('formatInnerList', () => {
    it('formats typed integer items (CTA-5004-B §4.1 item 14 example)', () => {
      expect(
        formatInnerList('br', [
          { value: 5000, type: 'v' },
          { value: 320, type: 'a' },
        ]),
      ).toBe('(5000;v 320;a)')
    })
    it('rounds buffer length and throughput to the nearest 100', () => {
      expect(formatInnerList('bl', [{ value: 4068 }])).toBe('(4100)')
      expect(formatInnerList('mtp', [{ value: 25449, type: 'v' }])).toBe('(25400;v)')
    })
    it('quotes and escapes string items', () => {
      expect(formatInnerList('ec', [{ value: 'E"1\\' }])).toBe('("E\\"1\\\\")')
    })
  })

  describe('parseInnerList', () => {
    it('round-trips integer lists with object types', () => {
      expect(parseInnerList('(5000;v 320;a)', 'integer')).toEqual([
        { value: 5000, type: 'v' },
        { value: 320, type: 'a' },
      ])
    })
    it('parses string lists with spaces inside quotes', () => {
      expect(parseInnerList('("a b" "c")', 'string')).toEqual([{ value: 'a b' }, { value: 'c' }])
    })
    it('rejects malformed values', () => {
      expect(parseInnerList('5000', 'integer')).toBeUndefined()
      expect(parseInnerList('(50.5)', 'integer')).toBeUndefined()
      expect(parseInnerList('("open)', 'string')).toBeUndefined()
      expect(parseInnerList('(abc)', 'string')).toBeUndefined()
    })
  })

  describe('encodeCmcdData', () => {
    it('drops integers outside the SFV range (RFC 8941 §3.3.1)', () => {
      expect(encodeCmcdData({ ltc: 1e15, dfa: 999_999_999_999_999 })).toEqual({ dfa: 999_999_999_999_999 })
      expect(encodeCmcdData({ bl: [{ value: 1e15 }] })).toEqual({})
    })

    it('encodes the draft §4.2.1 record example in alphabetical key order', () => {
      const encoded = encodeCmcdData({
        v: 2,
        sta: 'p',
        e: 't',
        sid: '6e2fb550-c457-11e9-bb97-0800200c9a66',
        br: [
          { value: 5000, type: 'v' },
          { value: 320, type: 'a' },
        ],
        bl: [{ value: 4068 }],
        bsd: [{ value: 321 }],
      })
      expect(Object.keys(encoded)).toEqual(['bl', 'br', 'bsd', 'e', 'sid', 'sta', 'v'])
      expect(encoded).toEqual({
        bl: '(4100)',
        br: '(5000;v 320;a)',
        bsd: '(321)',
        e: 't',
        sid: '6e2fb550-c457-11e9-bb97-0800200c9a66',
        sta: 'p',
        v: 2,
      })
    })
    it('omits false booleans, pr=1 and invalid values', () => {
      expect(
        encodeCmcdData({
          bs: false,
          bg: true,
          pr: 1,
          dfa: Number.NaN,
          sta: 'x' as never,
          sid: 'x'.repeat(65),
          ltc: 1234.4,
        }),
      ).toEqual({ bg: true, ltc: 1234 })
    })
    it('omits pr when it rounds to 1', () => {
      expect(encodeCmcdData({ pr: 1.0004 })).toEqual({})
    })
    it('drops a string list holding characters an SFV string cannot carry', () => {
      expect(encodeCmcdData({ ec: [{ value: 'caf\u00e9' }] })).toEqual({})
      expect(encodeCmcdData({ ec: [{ value: 'E1' }] })).toEqual({ ec: '("E1")' })
    })
    it('keeps non-default playback rates with three decimals', () => {
      expect(encodeCmcdData({ pr: 1.0512 })).toEqual({ pr: 1.051 })
    })
  })

  describe('decodeCmcdData', () => {
    it('decodes typed JSON and ignores unknown keys', () => {
      expect(decodeCmcdData({ bl: 4068, br: '(5000;v 320;a)', v: 2, e: 't', foo: 1, 'com.example-x': 'y' })).toEqual({
        bl: [{ value: 4068 }],
        br: [
          { value: 5000, type: 'v' },
          { value: 320, type: 'a' },
        ],
        v: 2,
        e: 't',
      })
    })
    it('decodes the all-strings form', () => {
      expect(decodeCmcdData({ v: '2', bs: '?1', sid: '"abc"', pr: '1.5', mtp: '(1200)' })).toEqual({
        v: 2,
        bs: true,
        sid: 'abc',
        pr: 1.5,
        mtp: [{ value: 1200 }],
      })
    })
    it('ignores values of the wrong type without affecting other keys', () => {
      expect(decodeCmcdData({ v: 'two', e: 'rr', sta: 'p', bl: 'nope' })).toEqual({ sta: 'p' })
    })
  })

  describe('CMCD conformance (dev/conformance/cmcd/records.json)', async () => {
    const { cmcd } = await import('../test/conformance')
    const { CMCD_EVENTS, CMCD_OBJECT_TYPES, CMCD_PLAY_STATES, CMCD_STREAM_TYPES, isSupportedCmcdVersion } =
      await import('./keys')
    const fixture = cmcd()

    it('allows exactly the fixture keys with their value types', () => {
      expect(CMCD_KEY_TYPES).toEqual(fixture.keys)
      expect(CMCD_MAX_STRING_LENGTH).toEqual(fixture.maxLength)
    })

    it('accepts exactly the fixture tokens', () => {
      expect([...CMCD_EVENTS]).toEqual(fixture.tokens.e)
      expect([...CMCD_PLAY_STATES]).toEqual(fixture.tokens.sta)
      expect([...CMCD_STREAM_TYPES]).toEqual(fixture.tokens.st)
      expect([...CMCD_OBJECT_TYPES]).toEqual(fixture.tokens.ot)
    })

    for (const c of fixture.values) {
      it(`${c.valid ? 'keeps' : 'drops'} ${c.key}=${JSON.stringify(c.value).slice(0, 40)}`, () => {
        expect(c.key in decodeCmcdData({ [c.key]: c.value })).toBe(c.valid)
      })
    }

    for (const c of fixture.versions) {
      it(`${c.supported ? 'processes' : 'drops'} a record with ${JSON.stringify(c.data)}`, () => {
        expect(isSupportedCmcdVersion(decodeCmcdData(c.data).v)).toBe(c.supported)
      })
    }

    const { decodeTimelinePayload } = await import('./timeline')
    for (const c of fixture.payloads) {
      it(`keeps the fixture records of a payload: ${c.note}`, () => {
        if (c.input) {
          const first = (c.payload as { data: unknown }[])[0]!
          expect(encodeCmcdData(c.input as CmcdData)).toEqual(first.data)
        }
        const kept = decodeTimelinePayload(new TextEncoder().encode(JSON.stringify(c.payload)))
          .map((r) => ({ t: r.t, data: decodeCmcdData(r.data) }))
          .filter((r) => isSupportedCmcdVersion(r.data.v))
          .map((r) => ({ t: r.t, keys: Object.keys(r.data).sort() }))
        expect(kept).toEqual(c.kept)
      })
    }
  })

  describe('sumListValues', () => {
    it('sums all items or one object type', () => {
      const items = [
        { value: 5000, type: 'v' as const },
        { value: 320, type: 'a' as const },
      ]
      expect(sumListValues(items)).toBe(5320)
      expect(sumListValues(items, 'a')).toBe(320)
      expect(sumListValues(items, 'tt')).toBeUndefined()
      expect(sumListValues(undefined)).toBeUndefined()
    })
  })
}
