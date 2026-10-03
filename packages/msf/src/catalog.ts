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
 * Catalog fields the pinned `moqtail` CMSF model does not keep yet: publish tracks
 * (draft-ietf-moq-msf-01 §5.1.5), the audio `samplerate` / `channelConfig` (§5.2.28, §5.2.29),
 * `isLive` (§5.2.7) and the init data of draft-ietf-moq-cmsf-01 §3.1 (`initDataList` /
 * `initRef`). A player reads them from the catalog bytes with {@link readCatalog} and
 * {@link parsePublishTracks}; a publisher builds its catalog as a {@link PublisherCatalog}.
 */

import type { CMSF, CMSFTrack } from 'moqtail'

/**
 * A track the catalog receiver is asked to publish, e.g. QoE or CMCD reports
 * (draft-ietf-moq-msf-01 §5.1.5). Field values may still contain `%variable%` references.
 */
export interface CMSFPublishTrack {
  name: string
  namespace?: string
  packaging: string
  role?: string
  eventType?: string
  mimeType?: string
  depends?: string[]
  /** Separate MOQT endpoint to publish to (draft-ietf-moq-msf-01 §5.2.36). */
  connectionUri?: string
  /** Credential for publishing (draft-ietf-moq-msf-01 §5.2.37). */
  token?: string
  /** CMCD reporting configuration (draft-wilaw-moq-cmcd-event-timeline-00 §4.3), unvalidated. */
  cmcdConfig?: unknown
}

/** The MSF version this demo's catalogs follow, and the only one its players read (MSF-01 §5.1.1). */
export const MSF_VERSION = 'draft-01'

/** An init segment in the catalog (MSF-01 §5.1.7), referenced by a track's `initRef`. */
export interface InitData {
  /** Unique within the catalog. */
  id: string
  /** `inline`: `data` is the init segment, Base64-encoded. */
  type: 'inline'
  data: string
}

/**
 * A catalog track as CMSF-01 describes it. Its init segment is an {@link InitData} named by
 * `initRef` (CMSF-01 §3.1), so the model's per-track `initData` is left out.
 */
export interface PublisherTrack extends Omit<CMSFTrack, 'initData'> {
  /** Whether Objects will still be added to the track (MSF-01 §5.2.7, required). */
  isLive: boolean
  /** The `id` of the track's {@link InitData} (MSF-01 §5.2.13). */
  initRef?: string
  /** Audio samples per second (MSF-01 §5.2.28). */
  samplerate?: number
  /** Audio channel configuration, e.g. '2' (MSF-01 §5.2.29). */
  channelConfig?: string
}

/** The catalog a publisher sends: the `moqtail` model plus the fields above. */
export interface PublisherCatalog extends Omit<CMSF, 'tracks'> {
  tracks: PublisherTrack[]
  publishTracks?: CMSFPublishTrack[]
  /** Serialized after `tracks`, as MSF-01 §5.1.7 requires. */
  initDataList?: InitData[]
}

/** What {@link readCatalog} finds in a catalog besides the `moqtail` model. */
export interface CatalogInit {
  /** Each track's init segment by track name. */
  initData: ReadonlyMap<string, Uint8Array<ArrayBuffer>>
  /** Why a track has no init segment. */
  warnings: string[]
}

/**
 * Reads a catalog payload before the `moqtail` model parses it: refuses a version other than
 * {@link MSF_VERSION} (MSF-01 §5.1.1: "A subscriber MUST NOT attempt to parse a catalog
 * version which it does not understand") and resolves each track's init segment. A track's
 * `initRef` names an `initDataList` entry (CMSF-01 §3.1); a track without one may carry the
 * moqtail model's own `initData` (as `client-js` publishes). Throws when the payload is not a
 * JSON object or its version is not {@link MSF_VERSION}.
 */
export function readCatalog(payload: ArrayBufferLike | Uint8Array): CatalogInit {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload)
  const catalog: unknown = JSON.parse(new TextDecoder().decode(bytes))
  if (typeof catalog !== 'object' || catalog === null || Array.isArray(catalog)) {
    throw new Error('the catalog is not a JSON object')
  }
  const root = catalog as Record<string, unknown>
  if (root['version'] !== MSF_VERSION) {
    throw new Error(`unsupported catalog version ${JSON.stringify(root['version'])}, expected "${MSF_VERSION}"`)
  }

  const warnings: string[] = []
  const inline = new Map<string, string>()
  if (Array.isArray(root['initDataList'])) {
    for (const entry of root['initDataList'] as unknown[]) {
      if (typeof entry !== 'object' || entry === null) continue
      const { id, type, data } = entry as Record<string, unknown>
      if (isString(id) && type === 'inline' && isString(data)) inline.set(id, data)
      else warnings.push(`ignoring initDataList entry ${JSON.stringify(id)}: not inline Base64 data`)
    }
  }

  const initData = new Map<string, Uint8Array<ArrayBuffer>>()
  const tracks = Array.isArray(root['tracks']) ? (root['tracks'] as unknown[]) : []
  for (const track of tracks) {
    if (typeof track !== 'object' || track === null) continue
    const { name, initRef, initData: own } = track as Record<string, unknown>
    if (!isString(name)) continue
    const encoded = isString(initRef) ? inline.get(initRef) : isString(own) ? own : undefined
    if (isString(initRef) && encoded === undefined) {
      warnings.push(`track ${name}: no initDataList entry ${JSON.stringify(initRef)}`)
    }
    const decoded = encoded === undefined ? undefined : decodeBase64(encoded)
    if (decoded) initData.set(name, decoded)
    else if (encoded !== undefined) warnings.push(`track ${name}: init data is not Base64`)
  }
  return { initData, warnings }
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    return Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))
  } catch {
    return undefined
  }
}

/** Publish tracks found in a catalog, and why any entry was dropped. */
export interface PublishTracks {
  tracks: CMSFPublishTrack[]
  warnings: string[]
}

/**
 * Reads the publish tracks of a catalog payload, optionally only those of `eventType`.
 * An invalid entry is dropped with a warning instead of failing: an unusable publish
 * track must never prevent media playback. Throws only when the payload is not JSON.
 */
export function parsePublishTracks(payload: ArrayBufferLike | Uint8Array, eventType?: string): PublishTracks {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload)
  const catalog: unknown = JSON.parse(new TextDecoder().decode(bytes))
  const result: PublishTracks = { tracks: [], warnings: [] }
  if (typeof catalog !== 'object' || catalog === null) return result
  const entries = (catalog as Record<string, unknown>)['publishTracks']
  if (!Array.isArray(entries)) return result
  entries.forEach((entry, index) => {
    const track = validatePublishTrack(entry)
    if (typeof track === 'string') result.warnings.push(`ignoring publishTracks[${index}]: ${track}`)
    else if (eventType === undefined || track.eventType === eventType) result.tracks.push(track)
  })
  return result
}

function isString(v: unknown): v is string {
  return typeof v === 'string'
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => isString(item))
}

/** Validates one publish track entry, returning the reason when it is invalid. */
function validatePublishTrack(track: unknown): CMSFPublishTrack | string {
  if (typeof track !== 'object' || track === null) return 'not an object'
  const t = track as Record<string, unknown>
  if (!isString(t['name'])) return 'name must be a string'
  if (!isString(t['packaging'])) return 'packaging must be a string'

  const result: CMSFPublishTrack = { name: t['name'], packaging: t['packaging'] }
  for (const key of ['namespace', 'role', 'eventType', 'mimeType', 'connectionUri', 'token'] as const) {
    const value = t[key]
    if (value === undefined) continue
    if (!isString(value)) return `${key} must be a string`
    result[key] = value
  }
  if (t['depends'] !== undefined) {
    if (!isStringArray(t['depends'])) return 'depends must be an array of strings'
    result.depends = t['depends']
  }
  if (t['cmcdConfig'] !== undefined) result.cmcdConfig = t['cmcdConfig']
  return result
}

if (import.meta.vitest) {
  const { describe, it, expect } = import.meta.vitest

  const encode = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj))
  const base = {
    version: MSF_VERSION,
    tracks: [{ name: 'video', packaging: 'cmaf', role: 'video', codec: 'avc1.42E01E' }],
  }

  describe('readCatalog', () => {
    it('refuses a version it does not understand', () => {
      expect(() => readCatalog(encode({ ...base, version: '1' }))).toThrow('unsupported catalog version "1"')
      expect(() => readCatalog(encode({ tracks: [] }))).toThrow('unsupported catalog version')
      expect(() => readCatalog(encode([]))).toThrow('not a JSON object')
    })

    it('resolves initRef through the initDataList', () => {
      const { initData, warnings } = readCatalog(
        encode({
          version: MSF_VERSION,
          tracks: [
            { name: 'video', initRef: 'v' },
            { name: 'audio', initRef: 'a' },
            { name: 'shared', initRef: 'v' },
          ],
          initDataList: [
            { id: 'v', type: 'inline', data: 'AAEC' },
            { id: 'a', type: 'inline', data: 'AwQ=' },
          ],
        }),
      )
      expect(warnings).toEqual([])
      expect(initData.get('video')).toEqual(new Uint8Array([0, 1, 2]))
      expect(initData.get('audio')).toEqual(new Uint8Array([3, 4]))
      expect(initData.get('shared')).toEqual(new Uint8Array([0, 1, 2]))
    })

    it("falls back to the moqtail model's per-track initData", () => {
      const { initData } = readCatalog(encode({ version: MSF_VERSION, tracks: [{ name: 'video', initData: 'AAEC' }] }))
      expect(initData.get('video')).toEqual(new Uint8Array([0, 1, 2]))
    })

    it('warns about init data it cannot use', () => {
      const { initData, warnings } = readCatalog(
        encode({
          version: MSF_VERSION,
          tracks: [
            { name: 'missing', initRef: 'nope' },
            { name: 'bad', initRef: 'b' },
          ],
          initDataList: [
            { id: 'b', type: 'inline', data: '%%%' },
            { id: 'url', type: 'url', data: 'x' },
          ],
        }),
      )
      expect(initData.size).toBe(0)
      expect(warnings).toEqual([
        'ignoring initDataList entry "url": not inline Base64 data',
        'track missing: no initDataList entry "nope"',
        'track bad: init data is not Base64',
      ])
    })
  })

  describe('parsePublishTracks', () => {
    it('parses publish tracks and filters by eventType', () => {
      const payload = encode({
        ...base,
        publishTracks: [
          {
            namespace: 'example.com/cmcd',
            name: '%player-id%',
            packaging: 'eventtimeline',
            eventType: 'urn:cta:cmcd:2026',
            cmcdConfig: { events: ['t'], enabledKeys: ['bl'] },
          },
          { name: '4', packaging: 'moqmetrics', role: 'metrics' },
        ],
      })
      expect(parsePublishTracks(payload).tracks).toHaveLength(2)
      const cmcd = parsePublishTracks(payload.buffer, 'urn:cta:cmcd:2026').tracks
      expect(cmcd).toHaveLength(1)
      expect(cmcd[0]!.cmcdConfig).toEqual({ events: ['t'], enabledKeys: ['bl'] })
    })

    it('drops invalid publish tracks with a warning', () => {
      const { tracks, warnings } = parsePublishTracks(
        encode({ ...base, publishTracks: [{ packaging: 'eventtimeline' }, { name: 'x', packaging: 1 }] }),
      )
      expect(tracks).toEqual([])
      expect(warnings).toEqual([
        'ignoring publishTracks[0]: name must be a string',
        'ignoring publishTracks[1]: packaging must be a string',
      ])
    })

    it('returns no publish tracks when the field is absent', () => {
      expect(parsePublishTracks(encode(base))).toEqual({ tracks: [], warnings: [] })
    })
  })
}
