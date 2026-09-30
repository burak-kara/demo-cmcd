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
 * (draft-ietf-moq-msf-01 §5.1.5) and the audio `samplerate` / `channelConfig` (§5.2.28,
 * §5.2.29). A player reads publish tracks from the catalog bytes with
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

/** A catalog track with the audio fields MSF-01 requires on audio tracks. */
export interface PublisherTrack extends CMSFTrack {
  /** Audio samples per second (MSF-01 §5.2.28). */
  samplerate?: number
  /** Audio channel configuration, e.g. '2' (MSF-01 §5.2.29). */
  channelConfig?: string
}

/** The catalog a publisher sends: the `moqtail` model plus the fields above. */
export interface PublisherCatalog extends CMSF {
  tracks: PublisherTrack[]
  publishTracks?: CMSFPublishTrack[]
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
    version: '1',
    tracks: [{ name: 'video', packaging: 'cmaf', role: 'video', codec: 'avc1.42E01E' }],
  }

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
