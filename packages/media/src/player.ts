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
  Location,
  logger,
  MOQtailClient,
  MoqtObject,
  RequestError,
  Tuple,
} from 'moqtail'
import { appendSegment } from './append'
import { GroupSequencer } from './group-sequencer'
import { locWallClockMs } from './loc'

interface MOQStreamStruct {
  trackName: string
  source: ReadableStream<MoqtObject>
  requestId: bigint
  buffer?: {
    sourceBuffer: SourceBuffer
    ac: AbortController
  }
}

interface SubscribeOptions {
  trackName: string
  priority?: number
}

/** The part of the relay session a player uses: it never connects or disconnects it. */
export type PlayerClient = Pick<MOQtailClient, 'subscribe' | 'unsubscribe' | 'fetch'>

export interface PlayerOptions {
  /**
   * The relay session to play from ({@link connectRelay}), shared with the CMCD reports and
   * the players of later track switches; its owner disconnects it.
   */
  client: PlayerClient
  /** The namespace to use for this session. */
  namespace: Tuple
  /** Whether to receive the catalog via SUBSCRIBE message. */
  receiveCatalogViaSubscribe?: boolean
  /** Catalog location (default: group 0, object 1) */
  catalogLocation?: [Location, Location]
  /** Called after each media object is appended to its SourceBuffer. */
  onMediaAppended?: (info: MediaAppendInfo) => void
  /** Called when a media stream ends with an error (a failed append included); playback of that track stops. */
  onStreamError?: (trackName: string, error: unknown) => void
}

export interface MediaAppendInfo {
  role: 'video' | 'audio'
  /** End of the SourceBuffer's last buffered range after the append, in seconds. */
  bufferedEnd: number
  /** LOC Timestamp property of the object in ms since the Unix epoch, if present. */
  locTimestampMs?: number
}

const DefaultOptions: Required<Omit<PlayerOptions, 'client' | 'namespace'>> = {
  receiveCatalogViaSubscribe: false,
  catalogLocation: [new Location(0n, 0n), new Location(0n, 1n)],
  onMediaAppended: () => {},
  onStreamError: () => {},
}

export class Player {
  #catalog: CMSFCatalog | null = null
  #catalogPayload: Uint8Array | null = null
  readonly #client: PlayerClient
  /** Set at once by {@link dispose}: work still in flight stops instead of resuming. */
  #disposed = false
  /** The catalog stream being read, so that dispose can end the read. */
  #catalogReader: ReadableStreamDefaultReader<MoqtObject> | null = null

  #element: HTMLVideoElement | null = null
  #mse: MediaSource | undefined
  #objectUrl: string | undefined
  #streams: MOQStreamStruct[] = []
  #options: Required<PlayerOptions>

  constructor(options: PlayerOptions) {
    this.#options = { ...DefaultOptions, ...options }
    this.#client = options.client
  }

  get catalog(): CMSFCatalog | null {
    return this.#catalog
  }

  /** The catalog as received, for the fields `CMSFCatalog` does not keep (publish tracks). */
  get catalogPayload(): Uint8Array | null {
    return this.#catalogPayload
  }

  async initialize() {
    // If we already received the catalog, skip initialization
    if (this.#catalog) return this.#catalog

    // Each player reads the catalog afresh. On a track switch the wait (the publisher sends it
    // every second) also spaces the previous player's unsubscribes from this player's
    // subscribes, which the relay refuses while a subscription to the track is still open.
    logger.log('player', 'Retrieving catalog...')
    try {
      this.#catalog = await this.#retrieveCatalog()
      logger.log('player', `Catalog retrieved — ${this.#catalog.getTracks().length} track(s)`)
    } catch (error) {
      logger.error('player', 'Failed to retrieve catalog', errorMessage(error))
      throw error
    }

    return this.#catalog
  }

  /** Stops playback and unsubscribes; the relay session stays open for its other users. */
  async dispose() {
    this.#disposed = true
    // Stop the media pipes first, so their ends are not reported as stream errors
    for (const struct of this.#streams) struct.buffer?.ac.abort()
    // End a catalog read still waiting for its object
    void this.#catalogReader?.cancel().catch(() => {})

    // Unsubscribe from all active streams
    const results = await Promise.allSettled(this.#streams.map((s) => this.#unsubscribe(s.requestId)))
    for (const result of results) {
      if (result.status === 'rejected') logger.debug('player', 'dispose: unsubscribe failed', result.reason)
    }

    if (this.#objectUrl) URL.revokeObjectURL(this.#objectUrl)

    // Reset state
    this.#catalog = null
    this.#catalogPayload = null
    this.#element = null
    this.#mse = undefined
    this.#objectUrl = undefined
    this.#streams = []
  }

  /** Buffer ahead of the playhead per media role, in ms. */
  bufferLengthsMs(): Partial<Record<'video' | 'audio', number>> {
    const result: Partial<Record<'video' | 'audio', number>> = {}
    const current = this.#element?.currentTime
    if (current === undefined) return result
    for (const struct of this.#streams) {
      const role = this.#catalog?.getRole(struct.trackName)
      if (!struct.buffer || (role !== 'video' && role !== 'audio')) continue
      const ranges = struct.buffer.sourceBuffer.buffered
      let ahead = 0
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= current && current <= ranges.end(i)) {
          ahead = ranges.end(i) - current
          break
        }
      }
      result[role] = ahead * 1000
    }
    return result
  }

  async attachMedia(element: HTMLVideoElement) {
    // Create a MediaSource and set it as the video element's source
    const mediaSource = new MediaSource()
    this.#objectUrl = URL.createObjectURL(mediaSource)
    element.src = this.#objectUrl
    this.#element = element
    this.#mse = mediaSource
  }

  async addMediaTrack(trackName: string) {
    if (!this.#mse) throw new Error('MediaSource not initialized')
    if (!this.#catalog) throw new Error('Catalog not loaded')

    logger.log('player', `addMediaTrack: "${trackName}"`)

    // We require a catalog entry to be present
    if (!this.#catalog.getByTrackName(trackName)) throw new Error(`Track not found in catalog: ${trackName}`)

    // Verify packaging is 'cmaf' or 'chunk-per-object'
    if (!this.#catalog.isCMAF(trackName))
      throw new Error(
        `Unsupported packaging type for track ${trackName}, only 'cmaf' and 'chunk-per-object' are supported`,
      )

    const codecString = this.#catalog.getCodecString(trackName)
    const role = this.#catalog.getRole(trackName)
    logger.log('player', `addMediaTrack: "${trackName}" role=${role} codec=${codecString}`)

    // Get the stream struct
    const struct = await this.#subscribe({ trackName })

    // Create new Source Buffer
    await this.#newSourceBufferMSE(struct, trackName)

    logger.log('player', `addMediaTrack: SourceBuffer created for "${trackName}" requestId=${struct.requestId}`)

    // Return the request ID
    return struct.requestId
  }

  async startMedia() {
    const element = this.#element
    const mse = this.#mse
    if (!element || !mse) throw new Error('Media element not attached')
    if (this.#streams.length === 0) throw new Error('No active media streams to start')

    logger.log('player', `startMedia: ${this.#streams.length} stream(s), MSE state="${mse.readyState}"`)

    // Seek to buffer end
    let gotNotification = 0
    let target = 0
    const bufferNotification = (end: number) => {
      if (gotNotification >= this.#streams.length) return false

      // For live, seek to the max end, for VOD seek to the min start
      target = Math.max(target, end)

      gotNotification++
      logger.log(
        'player',
        `bufferNotification: stream ${gotNotification}/${this.#streams.length} ready, bufferEnd=${end.toFixed(3)}s`,
      )
      if (gotNotification === this.#streams.length) {
        // Don't seek/play if already playing
        const alreadyPlaying = !element.paused && !element.ended && element.readyState > 2

        if (alreadyPlaying) {
          logger.debug('player', 'Already playing, skipping seek/play')
          return true
        }

        logger.log('player', `All buffers ready — seeking to ${target.toFixed(3)}s and calling play()`)
        element.currentTime = target
        element
          .play()
          .then(() => logger.log('player', 'play() resolved'))
          .catch((e) => logger.error('player', 'play() rejected', e))
      }
      return true
    }

    // Iterate over all added roles
    for (const struct of this.#streams) {
      logger.log('player', `startMedia: setting up stream for "${struct.trackName}" requestId=${struct.requestId}`)

      // Get the init segment for the track
      const initSegment = this.#catalog?.getInitData(struct.trackName)
      if (!initSegment) {
        await this.#unsubscribe(struct.requestId)
        throw new Error(`Failed to get init segment for track: ${struct.trackName}`)
      }
      logger.debug('player', `startMedia: init segment size=${initSegment.byteLength}B for "${struct.trackName}"`)

      // Get the Buffer and AbortController for this track
      if (!struct.buffer) throw new Error(`No SourceBuffer for track: ${struct.trackName}`)
      const { sourceBuffer, ac } = struct.buffer
      const role = this.#catalog?.getRole(struct.trackName)

      // Append the init segment
      try {
        await appendSegment(sourceBuffer, initSegment, element.currentTime)
        logger.log('player', `startMedia: init segment appended for "${struct.trackName}"`)
      } catch (error) {
        await this.#unsubscribe(struct.requestId)
        throw new Error(`Failed to append init segment for track ${struct.trackName}: ${errorMessage(error)}`)
      }

      // MSE State
      let kickStarted = false
      let objectCount = 0
      const sequencer = new GroupSequencer()

      // Create the WritableStream to handle incoming objects
      const writable = new WritableStream<MoqtObject>({
        write: async (object) => {
          // Skip end-of-group objects
          if (object.isEndOfGroup()) {
            logger.debug(
              'player',
              `[${struct.trackName}] end-of-group (group=${object.groupId}, obj=${object.objectId})`,
            )
            return
          }

          objectCount++
          if (objectCount === 1) {
            logger.log(
              'player',
              `[${struct.trackName}] first object received — group=${object.groupId} obj=${object.objectId} size=${object.payload?.byteLength ?? 0}B`,
            )
          } else if (objectCount % 30 === 0) {
            const buf = sourceBuffer.buffered
            const bufEnd = buf.length > 0 ? buf.end(buf.length - 1).toFixed(3) : 'none'
            logger.debug(
              'player',
              `[${struct.trackName}] object #${objectCount} group=${object.groupId} obj=${object.objectId} bufferEnd=${bufEnd}s`,
            )
          }

          if (!object.payload || !isArrayBufferBacked(object.payload)) {
            logger.warn('player', `[${struct.trackName}] payload missing or not ArrayBuffer-backed, ignoring`)
            return
          }

          // Do not append after the pipe was aborted
          ac.signal.throwIfAborted()

          if (!sequencer.accept(object.location.group, object.location.object)) return

          await appendSegment(sourceBuffer, object.payload, element.currentTime)

          if (sourceBuffer.buffered.length > 0 && (role === 'video' || role === 'audio')) {
            const info: MediaAppendInfo = {
              role,
              bufferedEnd: sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1),
            }
            const locTimestampMs = locWallClockMs(object.properties)
            if (locTimestampMs !== undefined) info.locTimestampMs = locTimestampMs
            this.#options.onMediaAppended(info)
          }

          // Check the buffered amount
          if (sourceBuffer.buffered.length > 0 && !kickStarted) {
            const minStart = sourceBuffer.buffered.start(0)
            const maxEnd = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1)
            const bufferDuration = maxEnd - minStart
            logger.debug(
              'player',
              `[${struct.trackName}] buffered ${bufferDuration.toFixed(3)}s (${minStart.toFixed(3)}–${maxEnd.toFixed(3)}s), kickStarted=${kickStarted}`,
            )
            if (bufferDuration > 1.0) {
              kickStarted = true
              bufferNotification(maxEnd)
            }
          }
        },
      })

      // Pipe to the writable stream
      logger.log('player', `startMedia: piping "${struct.trackName}" stream into WritableStream`)
      // preventCancel: the subscription ends by unsubscribing, and the session is shared, so
      // objects still in flight go into a stream nobody reads rather than a cancelled one.
      void struct.source
        .pipeTo(writable, { signal: ac.signal, preventCancel: true })
        .catch((error: unknown) => {
          if (error instanceof DOMException && error.name === 'AbortError') {
            logger.log('player', `[${struct.trackName}] pipeTo aborted`)
            return
          }
          logger.error('player', `[${struct.trackName}] pipeTo error: ${errorMessage(error)}`)
          this.#options.onStreamError(struct.trackName, error)
        })
        .finally(() => {
          logger.log('player', `[${struct.trackName}] stream finished — MSE readyState="${mse.readyState}"`)
          // An aborted pipe is a teardown, not the end of the presentation
          if (!ac.signal.aborted && mse.readyState === 'open') mse.endOfStream()
        })
    }
  }

  async #newSourceBufferMSE(struct: MOQStreamStruct, trackName: string) {
    const mse = this.#mse
    if (!mse) throw new Error('MediaSource not initialized')

    logger.log('player', `#newSourceBufferMSE: "${trackName}" MSE readyState="${mse.readyState}"`)

    // Wait for media source to be open
    if (mse.readyState === 'closed') {
      logger.log('player', '#newSourceBufferMSE: waiting for MSE sourceopen...')
      await new Promise<void>((resolve) => mse.addEventListener('sourceopen', () => resolve(), { once: true }))
      logger.log('player', '#newSourceBufferMSE: MSE sourceopen fired')
    }

    // Get the MIME type
    const codecString = this.#catalog?.getCodecString(trackName)
    const role = this.#catalog?.getRole(trackName)
    if (!codecString || !role) {
      await this.#unsubscribe(struct.requestId)
      throw new Error(`Failed to get codec or role for track: ${trackName}`)
    }

    // Check if the MIME type is supported
    const mimeType = `${role}/mp4; codecs="${codecString}"`
    logger.log(
      'player',
      `#newSourceBufferMSE: mimeType="${mimeType}" supported=${MediaSource.isTypeSupported(mimeType)}`,
    )
    if (!MediaSource.isTypeSupported(mimeType)) {
      await this.#unsubscribe(struct.requestId)
      throw new Error(`MIME type not supported: ${mimeType}`)
    }

    // Create a new SourceBuffer
    const sourceBuffer = mse.addSourceBuffer(mimeType)
    logger.log('player', `#newSourceBufferMSE: SourceBuffer added for "${trackName}"`)

    // Register the SourceBuffer
    struct.buffer = {
      ac: new AbortController(),
      sourceBuffer,
    }
  }

  async #retrieveCatalog(): Promise<CMSFCatalog> {
    const ns = this.#options.namespace.toUtf8Path()
    const via = this.#options.receiveCatalogViaSubscribe ? 'SUBSCRIBE' : 'FETCH'
    logger.log('player', `retrieveCatalog: ns="${ns}" via=${via}`)

    let struct: MOQStreamStruct
    if (this.#options.receiveCatalogViaSubscribe) {
      struct = await this.#subscribe({ trackName: 'catalog', priority: 0 })
    } else {
      const [startLoc, endLoc] = this.#options.catalogLocation
      logger.log(
        'player',
        `retrieveCatalog: FETCH group=${startLoc.group}:${startLoc.object} → ${endLoc.group}:${endLoc.object}`,
      )
      const result = await this.#client.fetch({
        groupOrder: GroupOrder.Original,
        priority: 0,
        typeAndProps: {
          type: FetchType.Standalone,
          props: {
            fullTrackName: getFullTrackName(this.#options.namespace, 'catalog'),
            startLocation: startLoc,
            endLocation: endLoc,
          },
        },
      })
      if (result instanceof RequestError) {
        logger.error(
          'player',
          `retrieveCatalog: FETCH failed — code=${result.errorCode} reason="${result.reasonPhrase.phrase}"`,
        )
        throw new Error(`Catalog fetch failed: ${result.reasonPhrase.phrase}`)
      }
      logger.log('player', `retrieveCatalog: FETCH OK requestId=${result.requestId}`)
      struct = {
        trackName: 'catalog',
        requestId: result.requestId,
        source: result.stream,
      }
    }

    // Pull the latest catalog object
    const reader = struct.source.getReader()
    this.#catalogReader = reader
    let payload: Uint8Array | undefined
    let objectsRead = 0
    try {
      while (!payload) {
        const result = await reader.read()
        if (this.#disposed) throw disposedError()
        if (result.done) {
          logger.error('player', `retrieveCatalog: stream closed after ${objectsRead} object(s) — no catalog data`)
          throw new Error('Catalog stream closed unexpectedly while waiting for data')
        }
        const value = result.value
        objectsRead++
        if (value.isEndOfGroup()) {
          logger.debug('player', `retrieveCatalog: skipping end-of-group object (#${objectsRead})`)
          continue
        }
        if (!value.payload) {
          logger.warn('player', 'Received catalog object without payload, ignoring')
          continue
        }
        logger.log(
          'player',
          `retrieveCatalog: got catalog payload — ${value.payload.byteLength}B (after ${objectsRead} read(s))`,
        )
        payload = value.payload
      }
    } finally {
      this.#catalogReader = null
      reader.releaseLock()
    }

    // Parse and store the catalog; the copy holds exactly the payload, whatever buffer it is a view of
    const catalog = CMSFCatalog.from(payload.slice().buffer)
    this.#catalogPayload = payload
    const tracks = catalog.getTracks()
    logger.log(
      'player',
      `retrieveCatalog: parsed ${tracks.length} track(s): ${tracks.map((t) => `${t.name}(${t.role})`).join(', ')}`,
    )

    if (this.#options.receiveCatalogViaSubscribe) await this.#unsubscribe(struct.requestId)
    return catalog
  }

  async #subscribe(params: SubscribeOptions): Promise<MOQStreamStruct> {
    const ftn = getFullTrackName(this.#options.namespace, params.trackName)
    logger.log('player', `subscribe: "${params.trackName}" ftn="${ftn.toString()}" priority=${params.priority ?? 0}`)

    const result = await this.#client.subscribe({
      fullTrackName: ftn,
      groupOrder: GroupOrder.Original,
      filterType: FilterType.NextGroupStart,
      forward: true,
      priority: params.priority ?? 0,
    })
    if (this.#disposed) {
      // Answered after dispose: on a shared session, a subscription left open would refuse
      // the next player's SUBSCRIBE for this track (DuplicateSubscription).
      if (!(result instanceof RequestError)) await this.#client.unsubscribe(result.requestId)
      throw disposedError()
    }
    if (result instanceof RequestError) {
      logger.error(
        'player',
        `subscribe: "${params.trackName}" failed — code=${result.errorCode} reason="${result.reasonPhrase.phrase}"`,
      )
      throw new Error(`Subscription failed: ${result.reasonPhrase.phrase}`)
    }
    logger.log('player', `subscribe: "${params.trackName}" OK requestId=${result.requestId}`)

    const struct: MOQStreamStruct = {
      trackName: params.trackName,
      requestId: result.requestId,
      source: result.stream,
    }

    // Add the stream to the pool
    this.#streams.push(struct)
    return struct
  }

  async #unsubscribe(requestId: bigint) {
    // Find the stream struct
    const struct = this.#streams.find((s) => s.requestId === requestId)
    if (!struct) throw new Error(`No active subscription found for requestId ${requestId}`)

    logger.log('player', `unsubscribe: "${struct.trackName}" requestId=${requestId}`)
    await this.#client.unsubscribe(struct.requestId)
    // Other unsubscribes may have changed the pool meanwhile: remove by identity, not by index
    this.#streams = this.#streams.filter((s) => s !== struct)
  }
}

function getFullTrackName(ns: Tuple, name: string): FullTrackName {
  return FullTrackName.tryNew(ns, new TextEncoder().encode(name))
}

function disposedError(): Error {
  return new Error('Player disposed')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isArrayBufferBacked(view: Uint8Array): view is Uint8Array<ArrayBuffer> {
  return view.buffer instanceof ArrayBuffer
}
