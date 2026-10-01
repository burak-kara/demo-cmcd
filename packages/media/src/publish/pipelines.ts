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

import { logger } from 'moqtail'
import { CMAFAudioMuxer, CMAFMuxer, opusPreSkip } from '../cmaf-muxer'
import { wallClockUs } from '../loc'
import type { TrackChannel } from './track-channel'

export interface VideoPipelineOptions {
  channel: TrackChannel
  /** `framerate` sets the fallback frame duration of the muxer. */
  config: VideoEncoderConfig & { framerate: number }
  onInit: (init: Uint8Array) => void
  onError: (error: DOMException) => void
}

/** VideoEncoder → CMAF muxer → track: one object per frame, a group per keyframe. */
export class VideoTrackPipeline {
  readonly #channel: TrackChannel
  readonly #encoder: VideoEncoder

  constructor({ channel, config, onInit, onError }: VideoPipelineOptions) {
    this.#channel = channel
    const muxer = new CMAFMuxer({
      width: config.width,
      height: config.height,
      frameDurationUs: Math.round(1_000_000 / config.framerate),
    })
    muxer.onInit = onInit
    muxer.onSegment = (segment) =>
      channel.push(segment.data, { newGroup: segment.isKey, keyFrame: segment.isKey, timestampUs: wallClockUs() })
    this.#encoder = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: onError })
    this.#encoder.configure(config)
  }

  encode(frame: VideoFrame, keyFrame: boolean): void {
    this.#encoder.encode(frame, { keyFrame })
  }

  close(): void {
    if (this.#encoder.state !== 'closed') this.#encoder.close()
    this.#channel.close()
  }
}

export interface AudioPipelineOptions {
  channel: TrackChannel
  /** Opus only: the muxer writes an Opus sample entry. */
  config: AudioEncoderConfig & { codec: 'opus' }
  /** Encoded packets joined into one object. */
  packetsPerObject: number
  /** Media time a group spans, in µs; a group starts with the first object of each span. */
  groupDurationUs: number
  onInit: (init: Uint8Array) => void
  onError: (error: DOMException) => void
}

/** AudioEncoder → CMAF muxer → track: `packetsPerObject` packets per object. */
export class AudioTrackPipeline {
  readonly #channel: TrackChannel
  readonly #encoder: AudioEncoder

  constructor({ channel, config, packetsPerObject, groupDurationUs, onInit, onError }: AudioPipelineOptions) {
    this.#channel = channel
    const muxer = new CMAFAudioMuxer(packetsPerObject)
    let group: number | undefined
    muxer.onInit = onInit
    muxer.onSegment = (segment) => {
      const index = Math.floor(segment.timestamp / groupDurationUs)
      channel.push(segment.data, { newGroup: index !== group, timestampUs: wallClockUs() })
      group = index
    }
    this.#encoder = new AudioEncoder({
      output: (chunk, meta) => {
        if (!muxer.initialized) {
          muxer.init({
            sampleRate: config.sampleRate,
            channels: config.numberOfChannels,
            preSkip: opusPreSkip(meta?.decoderConfig?.description),
          })
        }
        muxer.addAudioChunk(chunk)
      },
      error: onError,
    })
    this.#encoder.configure(config)
  }

  /** False once the encoder failed or closed; the error callback has reported why. */
  get ready(): boolean {
    return this.#encoder.state === 'configured'
  }

  encode(data: AudioData): void {
    this.#encoder.encode(data)
  }

  close(): void {
    if (this.#encoder.state !== 'closed') this.#encoder.close()
    this.#channel.close()
    logger.debug('publisher', 'audio pipeline closed')
  }
}
