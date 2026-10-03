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
  FullTrackName,
  LiveTrackSource,
  Location,
  LOCProperties,
  logger,
  MoqtObject,
  ObjectForwardingPreference,
  RequestError,
  type MOQtailClient,
  type Track,
} from 'moqtail'

/** The part of {@link MOQtailClient} publishing uses; tests supply a fake. */
export type PublishClient = Pick<
  MOQtailClient,
  | 'addOrUpdateTrack'
  | 'publish'
  | 'publishNamespace'
  | 'unpublishNamespace'
  | 'disconnect'
  | 'webTransport'
  | 'onSessionTerminated'
>

export interface PushOptions {
  /** Starts a new group: the object becomes object 0 of the next group id. */
  newGroup: boolean
  /** LOC Timestamp, wall-clock µs since the Unix epoch (draft-ietf-moq-loc-04). */
  timestampUs?: bigint
  /** LOC Video Frame Marking, for video objects: whether the object is a keyframe. */
  keyFrame?: boolean
}

export interface TrackChannelOptions {
  /**
   * The first group's ID (default 0). A publisher that restarts must start above every group it
   * published before under the same name (MSF-01 §6.1), e.g. at the wall clock in ms.
   */
  firstGroup?: bigint
  /**
   * Whether the track may start. Until it returns true, every group is dropped whole: a media
   * track waits for the catalog (MSF-01 §11.2).
   */
  startWhen?: () => boolean
}

/**
 * One published track: numbers groups (from `firstGroup`, then by 1) and objects, adds the LOC
 * properties, and hands each object to the library's live track source.
 */
export class TrackChannel {
  readonly #ftn: FullTrackName
  readonly #priority: number
  readonly #controller: ReadableStreamDefaultController<MoqtObject>
  readonly #startWhen: (() => boolean) | undefined
  #started: boolean
  /** The current group's ID; before the first group, the one before `firstGroup`. */
  #group: bigint
  #inGroup = false
  #object = 0n
  #closed = false

  private constructor(
    ftn: FullTrackName,
    priority: number,
    controller: ReadableStreamDefaultController<MoqtObject>,
    { firstGroup = 0n, startWhen }: TrackChannelOptions,
  ) {
    this.#ftn = ftn
    this.#priority = priority
    this.#controller = controller
    this.#startWhen = startWhen
    this.#started = startWhen === undefined
    this.#group = firstGroup - 1n
  }

  /** Adds the track to `client` and PUBLISHes it. Throws when the PUBLISH is rejected. */
  static async publish(
    client: PublishClient,
    namespace: string,
    name: string,
    priority: number,
    options: TrackChannelOptions = {},
  ): Promise<TrackChannel> {
    const ftn = FullTrackName.tryNew(namespace, name)
    let controller!: ReadableStreamDefaultController<MoqtObject>
    const stream = new ReadableStream<MoqtObject>({ start: (c) => (controller = c) })
    const track: Track = {
      fullTrackName: ftn,
      trackSource: { live: new LiveTrackSource(stream) },
      publisherPriority: priority,
    }
    client.addOrUpdateTrack(track)
    const result = await client.publish(ftn, true, track.trackAlias!)
    if (result instanceof RequestError) {
      throw new Error(`PUBLISH ${namespace}/${name} rejected: ${result.reasonPhrase.phrase}`)
    }
    return new TrackChannel(ftn, priority, controller, options)
  }

  push(payload: Uint8Array, options: PushOptions): void {
    if (this.#closed) return
    if (!this.#started) {
      // Only a new group can start the track; the rest of a dropped group is dropped too.
      if (!options.newGroup || !this.#startWhen?.()) return
      this.#started = true
    }
    if (options.newGroup) {
      this.#group++
      this.#object = 0n
      this.#inGroup = true
    } else if (!this.#inGroup) {
      throw new Error('the first object of a track must start a group')
    }
    const properties = new LOCProperties()
    if (options.timestampUs !== undefined) properties.addTimestamp(options.timestampUs)
    if (options.keyFrame !== undefined) properties.addVideoFrameMarking(options.keyFrame ? 1 : 0)
    const built = properties.build()
    const object = MoqtObject.newWithPayload(
      this.#ftn,
      new Location(this.#group, this.#object++),
      this.#priority,
      ObjectForwardingPreference.Subgroup,
      0n,
      built.length > 0 ? built : null,
      payload,
    )
    try {
      this.#controller.enqueue(object)
    } catch (error) {
      // The library closed the track; later objects would fail the same way.
      this.#closed = true
      logger.warn('publisher', `${this.#ftn.toString()}: track closed, dropping objects`, error)
    }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    try {
      this.#controller.close()
    } catch (error) {
      // The library already cancelled the stream (unpublish or disconnect); nothing left to end.
      logger.debug('publisher', `${this.#ftn.toString()}: stream already closed`, error)
    }
  }
}
