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

/**
 * CMCD v2 (CTA-5004-B) key definitions, restricted to the subset allowed over an
 * MSF Event Timeline track by draft-wilaw-moq-cmcd-event-timeline-00 §3.
 */

/** CMCD version carried in every report (`v` key). */
export const CMCD_VERSION = 2

/** Event Timeline `eventType` identifying a CMCD track (draft-wilaw-moq-cmcd-event-timeline-00 §4.2). */
export const CMCD_EVENT_TYPE = 'urn:cta:cmcd:2026'

/** MSF packaging value of an Event Timeline track (draft-ietf-moq-msf-01 §8.2). */
export const EVENT_TIMELINE_PACKAGING = 'eventtimeline'

/** MIME type of an Event Timeline track (draft-ietf-moq-msf-01 §8.2). */
export const EVENT_TIMELINE_MIME_TYPE = 'application/json'

/** Object type tokens usable as inner-list item parameters (CTA-5004-B `ot`). */
export const CMCD_OBJECT_TYPES = ['m', 'a', 'v', 'av', 'i', 'c', 'tt', 'k', 'o'] as const
export type CmcdObjectType = (typeof CMCD_OBJECT_TYPES)[number]

/**
 * Play state tokens (CTA-5004-B `sta`). `w` is listed in the key's token set but never
 * defined; it is accepted from others and never reported.
 */
export const CMCD_PLAY_STATES = ['s', 'p', 'k', 'r', 'a', 'w', 'e', 'f', 'q', 'd'] as const
export type CmcdPlayState = (typeof CMCD_PLAY_STATES)[number]

/** Stream type tokens (CTA-5004-B `st`). */
export const CMCD_STREAM_TYPES = ['v', 'l', 'll'] as const
export type CmcdStreamType = (typeof CMCD_STREAM_TYPES)[number]

/**
 * Event tokens usable as report triggers (draft-wilaw-moq-cmcd-event-timeline-00 §4.3).
 * `h` and `rr` are excluded because they reference HTTP request semantics.
 */
export const CMCD_EVENTS = [
  'abs',
  'abe',
  'ae',
  'as',
  'b',
  'bc',
  'c',
  'ce',
  'e',
  'm',
  'pc',
  'pe',
  'pr',
  'ps',
  'sk',
  't',
  'um',
] as const

export type CmcdEvent = (typeof CMCD_EVENTS)[number]

/** Wire type of a CMCD value. */
export type CmcdValueType = 'integer' | 'decimal' | 'boolean' | 'token' | 'string' | 'integerList' | 'stringList'

/**
 * Keys allowed in an Event Timeline CMCD report and their CTA-5004-B value type.
 * `ts` is absent: it is carried as the record's wall-clock index, never as a key.
 */
export const CMCD_KEY_TYPES = {
  bg: 'boolean',
  bl: 'integerList',
  br: 'integerList',
  bs: 'boolean',
  bsa: 'integerList',
  bsd: 'integerList',
  bsda: 'integerList',
  cen: 'string',
  cid: 'string',
  cs: 'string',
  dfa: 'integer',
  e: 'token',
  ec: 'stringList',
  lb: 'integerList',
  ltc: 'integer',
  msd: 'integer',
  mtp: 'integerList',
  pb: 'integerList',
  pr: 'decimal',
  pt: 'integer',
  sid: 'string',
  sn: 'integer',
  st: 'token',
  sta: 'token',
  tb: 'integerList',
  tbl: 'integerList',
  tpb: 'integerList',
  v: 'integer',
} as const satisfies Record<string, CmcdValueType>

export type CmcdKey = keyof typeof CMCD_KEY_TYPES

/** Maximum string lengths from CTA-5004-B Table 1. Longer values are dropped, not truncated. */
export const CMCD_MAX_STRING_LENGTH: Partial<Record<CmcdKey, number>> = {
  cen: 64,
  cid: 128,
  sid: 64,
}

/** One inner-list item, optionally tagged with the object type it applies to (CTA-5004-B §4.1 item 14). */
export interface CmcdListItem<T> {
  value: T
  type?: CmcdObjectType
}

/** Keys whose value is a token from a fixed set. */
export type CmcdTokenKey = { [K in CmcdKey]: (typeof CMCD_KEY_TYPES)[K] extends 'token' ? K : never }[CmcdKey]

/** Accepted tokens of every token-typed key. A token key without a set does not compile. */
export const CMCD_TOKENS = {
  e: CMCD_EVENTS,
  st: CMCD_STREAM_TYPES,
  sta: CMCD_PLAY_STATES,
} as const satisfies Record<CmcdTokenKey, readonly string[]>

/** TypeScript type of each non-token wire type. */
export interface CmcdValueTypes {
  integer: number
  decimal: number
  boolean: boolean
  string: string
  integerList: CmcdListItem<number>[]
  stringList: CmcdListItem<string>[]
}

/**
 * Typed CMCD report data, derived from {@link CMCD_KEY_TYPES} and {@link CMCD_TOKENS} so the
 * two cannot drift apart. Every field is optional; unknown values MUST be omitted (CTA-5004-B §3).
 */
export type CmcdData = {
  [K in CmcdKey]?: K extends CmcdTokenKey
    ? (typeof CMCD_TOKENS)[K][number]
    : CmcdValueTypes[Exclude<(typeof CMCD_KEY_TYPES)[K], 'token'>]
}

/** Whether `value` is one of the tokens accepted for the token-typed `key`. */
export function isCmcdToken(key: CmcdKey, value: string): boolean {
  const tokens: readonly string[] | undefined = (CMCD_TOKENS as Partial<Record<CmcdKey, readonly string[]>>)[key]
  return tokens?.includes(value) ?? false
}

export function isCmcdKey(key: string): key is CmcdKey {
  return Object.prototype.hasOwnProperty.call(CMCD_KEY_TYPES, key)
}

export function isCmcdEvent(token: string): token is CmcdEvent {
  return (CMCD_EVENTS as readonly string[]).includes(token)
}

export function isCmcdObjectType(token: string): token is CmcdObjectType {
  return (CMCD_OBJECT_TYPES as readonly string[]).includes(token)
}

export function isCmcdPlayState(token: string): token is CmcdPlayState {
  return (CMCD_PLAY_STATES as readonly string[]).includes(token)
}

export function isCmcdStreamType(token: string): token is CmcdStreamType {
  return (CMCD_STREAM_TYPES as readonly string[]).includes(token)
}

/**
 * Whether a report may be processed at all. Event Mode exists only in CMCD v2: a newer `v`
 * is dropped (CTA-5004-B §6), and a missing `v` means v1 (CTA-5004-B `v`), which has no
 * Event Mode.
 */
export function isSupportedCmcdVersion(v: number | undefined): boolean {
  return v === CMCD_VERSION
}
