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
  CMSFCatalog,
  FetchType,
  FilterType,
  FullTrackName,
  GroupOrder,
  logger,
  RequestError,
  type MOQtailClient,
  type MoqtObject,
  type Tuple,
} from 'moqtail'
import { readCatalog } from '@demo-cmcd/msf'

/** One independent catalog, as a player needs it. */
export interface Catalog {
  /** The `moqtail` model of the catalog. */
  model: CMSFCatalog
  /** The catalog as received, for the fields the model does not keep (publish tracks). */
  payload: Uint8Array
  /** Each track's init segment, by track name ({@link readCatalog}). */
  initData: ReadonlyMap<string, Uint8Array<ArrayBuffer>>
  /** The catalog group it is object 0 of. */
  group: bigint
}

/** The part of the relay session a catalog subscription uses. */
export type CatalogClient = Pick<MOQtailClient, 'subscribe' | 'unsubscribe' | 'fetch'>

/**
 * The catalog of one namespace for as long as a relay session lasts (draft-ietf-moq-msf-01 §5):
 * a SUBSCRIBE for the groups to come, and a Joining FETCH (offset 0) for the latest complete
 * catalog, which may not exist yet. Object 0 of each newer group is an independent catalog;
 * later objects of a group are delta updates, which this demo's publisher never sends and which
 * are ignored, as is anything older than the latest catalog.
 */
export class CatalogSubscription {
  readonly #client: CatalogClient
  readonly #requestId: bigint
  readonly #first: Promise<Catalog>
  #resolveFirst!: (catalog: Catalog) => void
  #rejectFirst!: (error: Error) => void
  #latest: Catalog | null = null
  #failed = false
  #closed = false
  #ended = false
  readonly #readers = new Set<ReadableStreamDefaultReader<MoqtObject>>()
  readonly #listeners = new Set<(catalog: Catalog) => void>()

  private constructor(client: CatalogClient, requestId: bigint) {
    this.#client = client
    this.#requestId = requestId
    this.#first = new Promise<Catalog>((resolve, reject) => {
      this.#resolveFirst = resolve
      this.#rejectFirst = reject
    })
    // Rejections are for whoever awaits `first`; an unawaited one is not an error here.
    this.#first.catch(() => {})
  }

  /** Subscribes to the catalog of `namespace`. Throws when the SUBSCRIBE is refused. */
  static async open(client: CatalogClient, namespace: Tuple): Promise<CatalogSubscription> {
    const fullTrackName = FullTrackName.tryNew(namespace, new TextEncoder().encode('catalog'))
    const subscribed = await client.subscribe({
      fullTrackName,
      groupOrder: GroupOrder.Original,
      filterType: FilterType.NextGroupStart,
      forward: true,
      priority: 0,
    })
    if (subscribed instanceof RequestError) {
      throw new Error(`Catalog subscription refused: ${subscribed.reasonPhrase.phrase}`)
    }
    const subscription = new CatalogSubscription(client, subscribed.requestId)
    void subscription.#read(subscribed.stream, 'subscription')
    // Not awaited: whichever brings a catalog first, the FETCH or the next group, resolves
    // `first`, so a FETCH the relay never answers holds nothing up.
    void subscription.#join()
    return subscription
  }

  /** The first catalog. Rejects when it is refused (its version) or the subscription ends first. */
  get first(): Promise<Catalog> {
    return this.#first
  }

  /** The newest catalog so far, or null before the first. */
  get latest(): Catalog | null {
    return this.#latest
  }

  /**
   * Whether the subscription has ended (closed, or ended by the relay, e.g. when the publisher
   * stopped): `latest` then no longer follows the publisher.
   */
  get ended(): boolean {
    return this.#ended
  }

  /**
   * Calls `listener` with each newer catalog that differs from the one before; a repeat of an
   * unchanged catalog is not an update. Returns the unsubscribe function.
   */
  onUpdate(listener: (catalog: Catalog) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Unsubscribes. The relay session stays open for its other users. */
  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#ended = true
    this.#fail(new Error('Catalog subscription closed'))
    for (const reader of this.#readers) void reader.cancel().catch(() => {})
    await this.#client.unsubscribe(this.#requestId)
  }

  /** The latest complete catalog the relay has, through a Joining FETCH from offset 0. */
  async #join(): Promise<void> {
    let fetched: Awaited<ReturnType<CatalogClient['fetch']>>
    try {
      fetched = await this.#client.fetch({
        priority: 0,
        groupOrder: GroupOrder.Original,
        typeAndProps: { type: FetchType.Relative, props: { joiningRequestId: this.#requestId, joiningStart: 0n } },
      })
    } catch (error) {
      logger.warn('catalog', `joining FETCH failed: ${errorMessage(error)}`)
      return
    }
    if (fetched instanceof RequestError) {
      // E.g. the relay holds no catalog object yet: the next group comes on the subscription.
      logger.log('catalog', `joining FETCH refused: ${fetched.reasonPhrase.phrase}`)
      return
    }
    void this.#read(fetched.stream, 'fetch')
  }

  async #read(stream: ReadableStream<MoqtObject>, source: 'fetch' | 'subscription'): Promise<void> {
    // A FETCH answered after close: nothing reads it.
    if (this.#closed) {
      void stream.cancel().catch(() => {})
      return
    }
    const reader = stream.getReader()
    this.#readers.add(reader)
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done || this.#closed) break
        this.#accept(value, source)
      }
    } catch (error) {
      if (!this.#closed) logger.debug('catalog', `${source} stream failed: ${errorMessage(error)}`)
    } finally {
      this.#readers.delete(reader)
      reader.releaseLock()
    }
    if (source === 'subscription') {
      this.#ended = true
      if (this.#latest && !this.#closed) logger.warn('catalog', 'catalog subscription ended')
      this.#fail(new Error('Catalog subscription ended before a catalog arrived'))
    }
  }

  #accept(object: MoqtObject, source: 'fetch' | 'subscription'): void {
    const { group, object: id } = object.location
    if (object.isEndOfGroup() || !object.payload) return
    if (id !== 0n) {
      logger.debug('catalog', `delta update ignored (group ${group}, object ${id})`)
      return
    }
    // MSF-01 §5: updates before the first object of the latest group are ignored.
    if (this.#latest && group <= this.#latest.group) return
    // The publisher repeats an unchanged catalog: newer, but not an update.
    if (this.#latest && sameBytes(this.#latest.payload, object.payload)) {
      this.#latest = { ...this.#latest, group }
      return
    }
    let catalog: Catalog
    try {
      // The version first: a catalog of another version must not be parsed (MSF-01 §5.1.1).
      const { initData, warnings } = readCatalog(object.payload)
      for (const warning of warnings) logger.warn('catalog', warning)
      // The copy holds exactly the payload, whatever buffer it is a view of.
      catalog = { model: CMSFCatalog.from(object.payload.slice().buffer), payload: object.payload, initData, group }
    } catch (error) {
      logger.warn('catalog', `catalog group ${group} refused: ${errorMessage(error)}`)
      if (!this.#latest) this.#fail(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const first = this.#latest === null
    this.#latest = catalog
    logger.log('catalog', `catalog group ${group} from the ${source}: ${catalog.model.getTracks().length} track(s)`)
    if (first) {
      this.#resolveFirst(catalog)
      return
    }
    for (const listener of this.#listeners) listener(catalog)
  }

  /** Rejects `first`, unless a catalog came first. */
  #fail(error: Error): void {
    if (this.#latest || this.#failed) return
    this.#failed = true
    this.#rejectFirst(error)
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i])
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
