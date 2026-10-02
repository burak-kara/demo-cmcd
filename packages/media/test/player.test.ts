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
import { FullTrackName, Location, MoqtObject, ObjectForwardingPreference, Tuple, type SubscribeOptions } from 'moqtail'
import { Player, type PlayerClient } from '../src'

const NAMESPACE = Tuple.fromUtf8Path('moqtail/red-fox')

const catalogObject = () =>
  MoqtObject.newWithPayload(
    FullTrackName.tryNew(NAMESPACE, new TextEncoder().encode('catalog')),
    new Location(0n, 0n),
    0,
    ObjectForwardingPreference.Subgroup,
    0n,
    null,
    new TextEncoder().encode(
      JSON.stringify({ version: '1', tracks: [{ name: 'v', packaging: 'cmaf', role: 'video', codec: 'avc1.42E01E' }] }),
    ),
  )

/** A relay session the test answers: SUBSCRIBEs wait for `answer`, objects for `deliver`. */
class FakeClient implements PlayerClient {
  readonly log: string[] = []
  #nextRequestId = 1n
  #pending: (() => void)[] = []
  #controllers = new Map<bigint, ReadableStreamDefaultController<MoqtObject>>()

  async subscribe(options: SubscribeOptions) {
    const name = new TextDecoder().decode(options.fullTrackName.name)
    const requestId = this.#nextRequestId++
    this.log.push(`subscribe ${name} ${requestId}`)
    await new Promise<void>((resolve) => this.#pending.push(resolve))
    const stream = new ReadableStream<MoqtObject>({ start: (c) => void this.#controllers.set(requestId, c) })
    return { requestId, stream }
  }

  async unsubscribe(requestId: bigint) {
    this.log.push(`unsubscribe ${requestId}`)
  }

  async fetch(): Promise<never> {
    throw new Error('not used')
  }

  async disconnect() {
    this.log.push('disconnect')
  }

  /** Answers the oldest pending SUBSCRIBE. */
  answer() {
    this.#pending.shift()?.()
  }

  deliver(requestId: bigint, object: MoqtObject) {
    this.#controllers.get(requestId)?.enqueue(object)
  }
}

const player = (client: FakeClient) =>
  new Player({ client: client as PlayerClient, namespace: NAMESPACE, receiveCatalogViaSubscribe: true })

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('Player on a shared relay connection', () => {
  it('reads the catalog over SUBSCRIBE, then unsubscribes it', async () => {
    const client = new FakeClient()
    const p = player(client)
    const initialized = p.initialize()
    await flush()
    client.answer()
    await flush()
    client.deliver(1n, catalogObject())
    const catalog = await initialized
    expect(catalog.getTracks().map((t) => t.name)).toEqual(['v'])
    expect(client.log).toEqual(['subscribe catalog 1', 'unsubscribe 1'])
  })

  it('dispose unsubscribes, stops initialize and never disconnects', async () => {
    const client = new FakeClient()
    const p = player(client)
    const initialized = p.initialize()
    await flush()
    client.answer()
    await flush()
    await p.dispose()
    await expect(initialized).rejects.toThrow('disposed')
    expect(client.log).toEqual(['subscribe catalog 1', 'unsubscribe 1'])
  })

  it('cancels a subscription answered after dispose', async () => {
    const client = new FakeClient()
    const p = player(client)
    const initialized = p.initialize()
    await flush()
    await p.dispose()
    client.answer()
    await expect(initialized).rejects.toThrow('disposed')
    expect(client.log).toEqual(['subscribe catalog 1', 'unsubscribe 1'])
  })
})
