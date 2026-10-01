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

import { BoxParser, createFile } from 'mp4box'
import type { ISOFile } from 'mp4box'
import { writeFragment } from './fragment'

export interface SegmentEvent {
  data: Uint8Array
  isKey: boolean
  timestamp: number
}

type TrackOptions = Parameters<ISOFile['addTrack']>[0]

/**
 * The init segment (ftyp + moov) of a fragmented file with one track, from mp4box. Fragments
 * are written by {@link writeFragment}: mp4box's `addSample` keeps every sample, and a second
 * copy of it in a moof + mdat, for the lifetime of the file.
 */
function initSegment(track: TrackOptions): { trackId: number; data: Uint8Array } {
  const file = createFile()
  const trackId = file.addTrack(track)
  // Segment options select the tracks the init segment describes.
  file.setSegmentOptions(trackId, undefined, {})
  return { trackId, data: new Uint8Array(file.initializeSegmentation().buffer) }
}

/** Converts µs to a timescale's units. */
const toTimescale = (us: number, timescale: number) => Math.round((us * timescale) / 1_000_000)

/**
 * CMAF muxer for a video track: one fragment (moof + mdat) per encoded frame.
 *
 * Flow:
 *   1. Encode with WebCodecs VideoEncoder
 *   2. addVideoChunk() ignores chunks until a keyframe carries the decoder config, then
 *      fires onInit once with the init segment (ftyp + moov)
 *   3. Every chunk after that produces a moof+mdat segment via onSegment; decode times count
 *      from the first chunk
 */
export class CMAFMuxer {
  static readonly TIMESCALE = 90000

  readonly #options: { width: number; height: number; frameDurationUs: number }
  #trackId: number | null = null
  #firstDts = 0
  #sequenceNumber = 0

  onInit: (moov: Uint8Array) => void = () => {}
  onSegment: (evt: SegmentEvent) => void = () => {}

  constructor(options: { width: number; height: number; frameDurationUs: number }) {
    this.#options = options
  }

  get initialized(): boolean {
    return this.#trackId !== null
  }

  addVideoChunk(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata): void {
    const dts = toTimescale(chunk.timestamp, CMAFMuxer.TIMESCALE)
    if (this.#trackId === null) {
      // Defer init until we have the decoder config from the first keyframe
      if (chunk.type !== 'key' || !meta?.decoderConfig?.description) return
      const init = initSegment({
        type: 'avc1',
        width: this.#options.width,
        height: this.#options.height,
        timescale: CMAFMuxer.TIMESCALE,
        avcDecoderConfigRecord: meta.decoderConfig.description as ArrayBuffer,
      })
      this.#trackId = init.trackId
      this.#firstDts = dts
      this.onInit(init.data)
    }

    const data = new Uint8Array(chunk.byteLength)
    chunk.copyTo(data)
    const isKey = chunk.type === 'key'
    // Chrome reports a duration of 0 for frames created without one (canvas, capture).
    const durationUs = chunk.duration || this.#options.frameDurationUs
    this.onSegment({
      data: writeFragment({
        sequenceNumber: ++this.#sequenceNumber,
        trackId: this.#trackId,
        baseMediaDecodeTime: dts - this.#firstDts,
        samples: [
          {
            duration: toTimescale(durationUs, CMAFMuxer.TIMESCALE),
            isSync: isKey,
            data,
          },
        ],
      }),
      isKey,
      timestamp: chunk.timestamp,
    })
  }
}

/** The fields of an encoded audio chunk the muxer reads. */
export type AudioChunk = Pick<EncodedAudioChunk, 'byteLength' | 'copyTo' | 'timestamp' | 'duration'>

/** Opus stream parameters, written to the `dOps` box (Opus in ISOBMFF §4.3.2). */
export interface OpusConfig {
  sampleRate: number
  channels: number
  /** Samples to discard from the start of the decoded stream, at 48 kHz. */
  preSkip: number
}

/**
 * Pre-skip from an Opus identification header ("OpusHead", RFC 7845 §5.1), as WebCodecs
 * may give in `decoderConfig.description`. Returns 0 without a valid header.
 */
export function opusPreSkip(description: AllowSharedBufferSource | undefined): number {
  if (!description) return 0
  const bytes = ArrayBuffer.isView(description)
    ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
    : new Uint8Array(description)
  const magic = String.fromCharCode(...bytes.subarray(0, 8))
  if (bytes.byteLength < 19 || magic !== 'OpusHead') return 0
  return bytes[10]! | (bytes[11]! << 8)
}

/**
 * CMAF muxer for an Opus audio track: one fragment (moof + mdat) per encoded chunk.
 * `onSegment` hands them out `chunksPerSegment` at a time, joined, so a publisher sends one
 * object per group of 20 ms packets instead of one per packet. MSE appends the joined
 * fragments in one call. `onInit` fires once from `init`; each segment carries the timestamp
 * of its first chunk. Decode times count from the first chunk.
 */
export class CMAFAudioMuxer {
  /** Opus in ISOBMFF uses a 48 kHz timescale whatever the input rate (§4.3). */
  static readonly TIMESCALE = 48000
  static readonly DEFAULT_PACKET_US = 20_000

  readonly #chunksPerSegment: number
  #trackId: number | null = null
  #firstDts: number | undefined
  #sequenceNumber = 0
  #fragments: Uint8Array[] = []
  #segmentStart = 0

  onInit: (moov: Uint8Array) => void = () => {}
  onSegment: (evt: SegmentEvent) => void = () => {}

  constructor(chunksPerSegment: number) {
    this.#chunksPerSegment = chunksPerSegment
  }

  get initialized(): boolean {
    return this.#trackId !== null
  }

  init(config: OpusConfig): void {
    if (this.#trackId !== null) return

    const dOps = new BoxParser.box.dOps()
    Object.assign(dOps, {
      Version: 0,
      OutputChannelCount: config.channels,
      PreSkip: config.preSkip,
      InputSampleRate: config.sampleRate,
      OutputGain: 0,
      // Family 0: mono or stereo, no mapping table.
      ChannelMappingFamily: 0,
    })

    const init = initSegment({
      type: 'Opus',
      hdlr: 'soun',
      timescale: CMAFAudioMuxer.TIMESCALE,
      samplerate: CMAFAudioMuxer.TIMESCALE,
      channel_count: config.channels,
      samplesize: 16,
      description: dOps,
    })
    this.#trackId = init.trackId
    this.onInit(init.data)
  }

  addAudioChunk(chunk: AudioChunk): void {
    if (this.#trackId === null) return

    const data = new Uint8Array(chunk.byteLength)
    chunk.copyTo(data)
    const dts = toTimescale(chunk.timestamp, CMAFAudioMuxer.TIMESCALE)
    this.#firstDts ??= dts
    // Without a duration, assume the 20 ms packets WebCodecs encodes by default.
    const duration = toTimescale(chunk.duration ?? CMAFAudioMuxer.DEFAULT_PACKET_US, CMAFAudioMuxer.TIMESCALE)

    if (this.#fragments.length === 0) this.#segmentStart = chunk.timestamp
    this.#fragments.push(
      writeFragment({
        sequenceNumber: ++this.#sequenceNumber,
        trackId: this.#trackId,
        baseMediaDecodeTime: dts - this.#firstDts,
        // Every Opus packet decodes on its own.
        samples: [{ duration, isSync: true, data }],
      }),
    )
    if (this.#fragments.length < this.#chunksPerSegment) return

    const size = this.#fragments.reduce((sum, f) => sum + f.byteLength, 0)
    const joined = new Uint8Array(size)
    let offset = 0
    for (const fragment of this.#fragments) {
      joined.set(fragment, offset)
      offset += fragment.byteLength
    }
    this.#fragments = []
    this.onSegment({ data: joined, isKey: true, timestamp: this.#segmentStart })
  }
}
