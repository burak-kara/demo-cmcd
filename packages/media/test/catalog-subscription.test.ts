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
import {
  FetchType,
  FullTrackName,
  Location,
  MoqtObject,
  ObjectForwardingPreference,
  ReasonPhrase,
  RequestError,
  RequestErrorCode,
  Tuple,
  type FetchOptions,
  type SubscribeOptions,
} from 'moqtail'
import { CatalogSubscription, Player, type Catalog, type CatalogClient, type PlayerClient } from '../src'

const NAMESPACE = Tuple.fromUtf8Path('moqtail/red-fox')

const catalogObject = (group: bigint, { version = 'draft-01', track = 'v', object = 0n } = {}) =>
  MoqtObject.newWithPayload(
    FullTrackName.tryNew(NAMESPACE, new TextEncoder().encode('catalog')),
    new Location(group, object),
    0,
    ObjectForwardingPreference.Subgroup,
    0n,
    null,
    new TextEncoder().encode(
      JSON.stringify({
        version,
        tracks: [{ name: track, packaging: 'cmaf', isLive: true, role: 'video', codec: 'avc1.42E01E', initRef: 'i' }],
        initDataList: [{ id: 'i', type: 'inline', data: 'AAEC' }],
      }),
    ),
  )

/**
 * A relay session the test answers. The SUBSCRIBE is answered at once with request ID 1; the
 * Joining FETCH is refused, or answered with a stream the test feeds.
 */
class FakeClient implements CatalogClient {
  readonly log: string[] = []
  fetches: FetchOptions[] = []
  refuseFetch = false
  #subscription: ReadableStreamDefaultController<MoqtObject> | undefined
  #fetch: ReadableStreamDefaultController<MoqtObject> | undefined

  async subscribe(options: SubscribeOptions): ReturnType<CatalogClient['subscribe']> {
    this.log.push(`subscribe ${new TextDecoder().decode(options.fullTrackName.name)}`)
    const stream = new ReadableStream<MoqtObject>({ start: (c) => void (this.#subscription = c) })
    return { requestId: 1n, stream }
  }

  async unsubscribe(requestId: bigint) {
    this.log.push(`unsubscribe ${requestId}`)
  }

  async fetch(options: FetchOptions) {
    this.fetches.push(options)
    if (this.refuseFetch) return new RequestError(RequestErrorCode.InvalidRange, 0n, new ReasonPhrase('no objects'))
    const stream = new ReadableStream<MoqtObject>({ start: (c) => void (this.#fetch = c) })
    return { requestId: 3n, stream }
  }

  live(object: MoqtObject) {
    this.#subscription!.enqueue(object)
  }

  joined(object: MoqtObject) {
    this.#fetch!.enqueue(object)
    this.#fetch!.close()
  }

  endSubscription() {
    this.#subscription!.close()
  }
}

const open = (client: FakeClient) => CatalogSubscription.open(client as unknown as CatalogClient, NAMESPACE)
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const names = (catalog: Catalog) => catalog.model.getTracks().map((t) => t.name)

describe('CatalogSubscription', () => {
  it('subscribes, then joins at the latest group with a Joining FETCH from offset 0 (MSF-01 §5)', async () => {
    const client = new FakeClient()
    const subscription = await open(client)
    expect(client.log).toEqual(['subscribe catalog'])
    expect(client.fetches.map((f) => f.typeAndProps)).toEqual([
      { type: FetchType.Relative, props: { joiningRequestId: 1n, joiningStart: 0n } },
    ])
    client.joined(catalogObject(7n))
    const first = await subscription.first
    expect([first.group, names(first)]).toEqual([7n, ['v']])
    expect(first.initData.get('v')).toEqual(new Uint8Array([0, 1, 2]))
  })

  it('takes the first catalog from the subscription when the relay has none to fetch', async () => {
    const client = new FakeClient()
    client.refuseFetch = true
    const subscription = await open(client)
    client.live(catalogObject(8n))
    expect((await subscription.first).group).toBe(8n)
  })

  it('reports each newer catalog and ignores older ones and delta updates', async () => {
    const client = new FakeClient()
    const subscription = await open(client)
    const updates: string[][] = []
    subscription.onUpdate((catalog) => updates.push(names(catalog)))
    client.live(catalogObject(8n))
    await subscription.first
    // The joining FETCH answers after the subscription delivered a newer group: ignored.
    client.joined(catalogObject(7n, { track: 'old' }))
    client.live(catalogObject(8n, { track: 'delta', object: 1n }))
    client.live(catalogObject(9n, { track: 'w' }))
    await flush()
    expect(updates).toEqual([['w']])
    expect(names(subscription.latest!)).toEqual(['w'])
  })

  it('does not report a repeat of an unchanged catalog', async () => {
    const client = new FakeClient()
    const subscription = await open(client)
    let updates = 0
    subscription.onUpdate(() => updates++)
    client.live(catalogObject(8n))
    await subscription.first
    client.live(catalogObject(9n))
    await flush()
    expect(updates).toBe(0)
    expect(subscription.latest!.group).toBe(9n)
  })

  it('says when the relay ends the subscription after a catalog', async () => {
    const client = new FakeClient()
    const subscription = await open(client)
    client.live(catalogObject(8n))
    await subscription.first
    expect(subscription.ended).toBe(false)
    client.endSubscription()
    await flush()
    expect(subscription.ended).toBe(true)
    expect(subscription.latest!.group).toBe(8n)
  })

  it('refuses a catalog version it does not understand (MSF-01 §5.1.1)', async () => {
    const client = new FakeClient()
    const subscription = await open(client)
    client.joined(catalogObject(7n, { version: '1' }))
    await expect(subscription.first).rejects.toThrow('unsupported catalog version "1"')
  })

  it('fails when the subscription ends before any catalog', async () => {
    const client = new FakeClient()
    client.refuseFetch = true
    const subscription = await open(client)
    client.endSubscription()
    await expect(subscription.first).rejects.toThrow('ended before a catalog')
  })

  it('throws when the SUBSCRIBE is refused', async () => {
    const client = new FakeClient()
    client.subscribe = async () => new RequestError(RequestErrorCode.DoesNotExist, 0n, new ReasonPhrase('no track'))
    await expect(open(client)).rejects.toThrow('Catalog subscription refused: no track')
  })

  it('close unsubscribes and never disconnects', async () => {
    const client = new FakeClient()
    const subscription = await open(client)
    await subscription.close()
    expect(client.log).toEqual(['subscribe catalog', 'unsubscribe 1'])
    await expect(subscription.first).rejects.toThrow('closed')
    expect(subscription.ended).toBe(true)
  })
})

describe('Player', () => {
  it('plays from the catalog it is given, and dispose never disconnects', async () => {
    const client = new FakeClient()
    client.refuseFetch = true
    const subscription = await open(client)
    client.live(catalogObject(8n))
    const player = new Player({
      client: client as unknown as PlayerClient,
      namespace: NAMESPACE,
      catalog: await subscription.first,
    })
    expect(player.catalog.getTracks().map((t) => t.name)).toEqual(['v'])
    await player.dispose()
    expect(client.log).toEqual(['subscribe catalog'])
  })
})
