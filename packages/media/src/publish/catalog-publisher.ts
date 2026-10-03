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

import type { PublisherCatalog } from '@demo-cmcd/msf'
import type { TrackChannel } from './track-channel'

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

/**
 * Publishes a catalog as one group per update: as soon as it is complete, then repeated so
 * late joiners get a fresh copy.
 */
export class CatalogPublisher {
  readonly #channel: TrackChannel
  readonly #catalog: PublisherCatalog
  #timer: ReturnType<typeof setInterval> | undefined
  #started = false
  #published = false

  constructor(channel: TrackChannel, catalog: PublisherCatalog) {
    this.#channel = channel
    this.#catalog = catalog
  }

  /** Whether the catalog has been published: media may follow (MSF-01 §11.2). */
  get published(): boolean {
    return this.#published
  }

  /**
   * Records a track's init segment as an inline `initDataList` entry that the track's `initRef`
   * names (draft-ietf-moq-cmsf-01 §3.1). Publishes the catalog at once if this completes it.
   */
  setInitData(trackName: string, init: Uint8Array): void {
    const track = this.#catalog.tracks.find((t) => t.name === trackName)
    if (!track) throw new Error(`no catalog track named ${trackName}`)
    const id = `${trackName}-init`
    const entry = { id, type: 'inline' as const, data: toBase64(init) }
    const list = (this.#catalog.initDataList ??= [])
    const index = list.findIndex((e) => e.id === id)
    if (index === -1) list.push(entry)
    else list[index] = entry
    track.initRef = id
    if (this.#started && !this.#published) this.publish()
  }

  /**
   * Publishes the catalog as a new group once every track has its init data: a player cannot
   * start a track without it. Returns whether it was published.
   */
  publish(): boolean {
    if (this.#catalog.tracks.some((t) => t.initRef === undefined)) return false
    // initDataList goes after the tracks (MSF-01 §5.1.7).
    const { initDataList, ...rest } = this.#catalog
    this.#channel.push(new TextEncoder().encode(JSON.stringify({ ...rest, initDataList })), { newGroup: true })
    this.#published = true
    return true
  }

  start(intervalMs: number): void {
    this.#started = true
    this.publish()
    this.#timer = setInterval(() => this.publish(), intervalMs)
  }

  /** Stops the updates and ends the catalog track. */
  stop(): void {
    clearInterval(this.#timer)
    this.#timer = undefined
    this.#channel.close()
  }
}
