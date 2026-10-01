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

/** Publishes a catalog as one group per update, repeated so late joiners get a fresh copy. */
export class CatalogPublisher {
  readonly #channel: TrackChannel
  readonly #catalog: PublisherCatalog
  #timer: ReturnType<typeof setInterval> | undefined

  constructor(channel: TrackChannel, catalog: PublisherCatalog) {
    this.#channel = channel
    this.#catalog = catalog
  }

  /** Records a track's init segment, carried base64-encoded in `initData`. */
  setInitData(trackName: string, init: Uint8Array): void {
    const track = this.#catalog.tracks.find((t) => t.name === trackName)
    if (!track) throw new Error(`no catalog track named ${trackName}`)
    track.initData = toBase64(init)
  }

  /**
   * Publishes the catalog as a new group once every track has its init data: a player cannot
   * start a track without it. Returns whether it was published.
   */
  publish(): boolean {
    if (this.#catalog.tracks.some((t) => t.initData === undefined)) return false
    this.#channel.push(new TextEncoder().encode(JSON.stringify(this.#catalog)), { newGroup: true })
    return true
  }

  start(intervalMs: number): void {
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
