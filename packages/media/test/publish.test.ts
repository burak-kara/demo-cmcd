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

import { describe, expect, it } from 'vitest'
import { ReasonPhrase, RequestError, RequestErrorCode, type MoqtObject, type Track } from 'moqtail'
import type { PublisherCatalog } from '@demo-cmcd/msf'
import { CatalogPublisher, PublishSession, TrackChannel, locWallClockMs, type PublishClient } from '../src'

/** The RequestError packages/cmcd/test/session.test.ts passes as `reject`. */
const rejected = () => new RequestError(RequestErrorCode.Unauthorized, 0n, new ReasonPhrase('no'))

/** Records every object the library's live track source reads. */
class FakeClient {
  readonly objects: MoqtObject[] = []
  readonly tracks: Track[] = []
  reject: RequestError | undefined
  addOrUpdateTrack(track: Track) {
    track.trackAlias ??= 1n
    this.tracks.push(track)
    track.trackSource.live!.onNewObject((object) => this.objects.push(object))
  }
  async publish() {
    return this.reject ?? { requestId: 1n, trackAlias: 1n }
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const channel = (client: FakeClient) =>
  TrackChannel.publish(client as unknown as PublishClient, 'moqtail/red-fox', 'video', 1)
const locations = (client: FakeClient) => client.objects.map((o) => `${o.location.group}:${o.location.object}`)

describe('TrackChannel', () => {
  it('numbers groups from 0 and objects within each group', async () => {
    const client = new FakeClient()
    const track = await channel(client)
    track.push(new Uint8Array([1]), { newGroup: true })
    track.push(new Uint8Array([2]), { newGroup: false })
    track.push(new Uint8Array([3]), { newGroup: true })
    await flush()
    expect(locations(client)).toEqual(['0:0', '0:1', '1:0'])
  })

  it('requires the first object to start a group', async () => {
    const track = await channel(new FakeClient())
    expect(() => track.push(new Uint8Array([1]), { newGroup: false })).toThrow('start a group')
  })

  it('carries the LOC Timestamp in microseconds', async () => {
    const client = new FakeClient()
    const track = await channel(client)
    track.push(new Uint8Array([1]), { newGroup: true, timestampUs: 1_756_885_678_361_000n, keyFrame: true })
    await flush()
    expect(locWallClockMs(client.objects[0]!.properties)).toBe(1_756_885_678_361)
  })

  it('closes without throwing after the library stopped the track', async () => {
    const client = new FakeClient()
    const track = await channel(client)
    track.push(new Uint8Array([1]), { newGroup: true })
    await flush()
    client.tracks[0]!.trackSource.live!.stop()
    await flush()
    expect(() => track.close()).not.toThrow()
  })

  it('throws when the PUBLISH is rejected', async () => {
    const client = new FakeClient()
    client.reject = rejected()
    await expect(channel(client)).rejects.toThrow('rejected')
  })
})

describe('CatalogPublisher', () => {
  it('publishes only once every track has its init data', async () => {
    const client = new FakeClient()
    const catalog: PublisherCatalog = {
      version: 'draft-01',
      tracks: [{ name: 'video', role: 'video', packaging: 'cmaf', codec: 'avc1.640028' }],
    }
    const publisher = new CatalogPublisher(await channel(client), catalog)
    expect(publisher.publish()).toBe(false)
    publisher.setInitData('video', new Uint8Array([0, 1, 2]))
    expect(publisher.publish()).toBe(true)
    await flush()
    const sent = JSON.parse(new TextDecoder().decode(client.objects[0]!.payload!))
    expect(sent.tracks[0].initData).toBe('AAEC')
  })
})

/** A connection that, like MOQtailClient, calls onSessionTerminated whenever it ends. */
class FakeConnection extends FakeClient {
  onSessionTerminated?: (reason?: unknown) => void
  closedSession = false
  readonly webTransport = { close: () => void (this.closedSession = true) }
  async publishNamespace() {
    return { requestId: 0n }
  }
  async unpublishNamespace() {}
  async disconnect(reason?: unknown) {
    this.onSessionTerminated?.(reason)
  }
}

describe('PublishSession', () => {
  const open = (client: FakeConnection, onClosed: (reason: unknown) => void) =>
    PublishSession.open('moqt://relay', 'moqtail/red-fox', {
      onClosed,
      connect: async () => client as unknown as PublishClient,
    })

  it('reports a connection that ends on its own', async () => {
    const client = new FakeConnection()
    const closed: unknown[] = []
    await open(client, (reason) => closed.push(reason))
    client.onSessionTerminated!(new Error('relay gone'))
    expect(closed).toEqual([new Error('relay gone')])
  })

  it('does not report its own close', async () => {
    const client = new FakeConnection()
    const closed: unknown[] = []
    const session = await open(client, (reason) => closed.push(reason))
    await session.close()
    expect(closed).toEqual([])
  })

  it('closes the WebTransport session that disconnect() leaves open', async () => {
    const client = new FakeConnection()
    const session = await open(client, () => {})
    await session.close()
    expect(client.closedSession).toBe(true)
  })
})
