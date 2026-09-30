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

import { BoxParser, createFile } from 'mp4box';
import type { ISOFile } from 'mp4box';

export interface SegmentEvent {
  data: Uint8Array;
  isKey: boolean;
  timestamp: number;
}

/**
 * CMAF muxer for a video track.
 * Uses mp4box.js to produce 1-sample-per-fragment fragmented MP4.
 *
 * Flow:
 *   1. Encode with WebCodecs VideoEncoder
 *   2. On first keyframe, call initVideo() to set up mp4box with the decoder config
 *   3. addVideoChunk() produces moof+mdat segments via onSegment
 *   4. onInit fires once with the moov (init segment) bytes
 */
export class CMAFMuxer {
  private file: ISOFile | null = null;
  private trackId: number | null = null;
  private initialized = false;
  private timescale = 90000;

  private pendingWidth = 0;
  private pendingHeight = 0;
  private _lastIsKey = false;
  private _lastTimestamp = 0;

  onInit: (moov: Uint8Array) => void = () => {};
  onSegment: (evt: SegmentEvent) => void = () => {};

  constructor() {}

  /**
   * Initialize the mp4box file for video encoding.
   * Must be called on the first keyframe when decoderConfig.description is available.
   */
  initVideo(width: number, height: number, avcDecoderConfigRecord: ArrayBuffer): void {
    if (this.initialized) return;
    this.initialized = true;
    this.pendingWidth = width;
    this.pendingHeight = height;

    const file = createFile();
    this.file = file;

    file.onSegment = (_id, _user, buffer, _nextSample, _isLast) => {
      this.onSegment({
        data: new Uint8Array(buffer),
        isKey: this._lastIsKey,
        timestamp: this._lastTimestamp,
      });
    };

    this.trackId = file.addTrack({
      type: 'avc1',
      width,
      height,
      timescale: this.timescale,
      avcDecoderConfigRecord,
    });

    file.setSegmentOptions(this.trackId, undefined, {
      nbSamplesPerFragment: 1,
      rapAlignement: false,
    });

    const initSeg = file.initializeSegmentation();
    file.start();
    this.onInit(new Uint8Array(initSeg.buffer));
  }

  addVideoChunk(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata): void {
    if (!this.initialized) {
      // Defer init until we have the decoder config from the first keyframe
      if (chunk.type !== 'key' || !meta?.decoderConfig?.description) return;
      this.initVideo(
        this.pendingWidth || 1280,
        this.pendingHeight || 720,
        meta.decoderConfig.description as ArrayBuffer,
      );
    }

    if (!this.file || this.trackId === null) return;

    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);

    const dts = Math.round((chunk.timestamp * this.timescale) / 1_000_000);
    const duration = chunk.duration
      ? Math.round((chunk.duration * this.timescale) / 1_000_000)
      : Math.round((1000 / 30) * (this.timescale / 1000));

    this._lastIsKey = chunk.type === 'key';
    this._lastTimestamp = chunk.timestamp;

    this.file.addSample(this.trackId, data, {
      duration,
      cts: dts,
      dts,
      is_sync: chunk.type === 'key',
    });
  }
}

/** The fields of an encoded audio chunk the muxer reads. */
export type AudioChunk = Pick<
  EncodedAudioChunk,
  'byteLength' | 'copyTo' | 'timestamp' | 'duration'
>;

/** Opus stream parameters, written to the `dOps` box (Opus in ISOBMFF §4.3.2). */
export interface OpusConfig {
  sampleRate: number;
  channels: number;
  /** Samples to discard from the start of the decoded stream, at 48 kHz. */
  preSkip: number;
}

/**
 * Pre-skip from an Opus identification header ("OpusHead", RFC 7845 §5.1), as WebCodecs
 * may give in `decoderConfig.description`. Returns 0 without a valid header.
 */
export function opusPreSkip(description: AllowSharedBufferSource | undefined): number {
  if (!description) return 0;
  const bytes = ArrayBuffer.isView(description)
    ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
    : new Uint8Array(description);
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (bytes.byteLength < 19 || magic !== 'OpusHead') return 0;
  return bytes[10]! | (bytes[11]! << 8);
}

/**
 * CMAF muxer for an Opus audio track. mp4box writes one fragment (moof+mdat) per encoded
 * chunk; `onSegment` hands them out `chunksPerSegment` at a time, joined, so a publisher
 * sends one object per group of 20 ms packets instead of one per packet. MSE appends the
 * joined fragments in one call. `onInit` fires once from `init`; each segment carries the
 * timestamp of its first chunk.
 */
export class CMAFAudioMuxer {
  /** Opus in ISOBMFF uses a 48 kHz timescale whatever the input rate (§4.3). */
  static readonly TIMESCALE = 48000;
  static readonly DEFAULT_PACKET_US = 20_000;

  private file: ISOFile | null = null;
  private trackId: number | null = null;
  private fragments: Uint8Array[] = [];
  private segmentStart = 0;

  onInit: (moov: Uint8Array) => void = () => {};
  onSegment: (evt: SegmentEvent) => void = () => {};

  constructor(private readonly chunksPerSegment: number) {}

  get initialized(): boolean {
    return this.file !== null;
  }

  init(config: OpusConfig): void {
    if (this.file) return;
    const file = createFile();
    this.file = file;

    file.onSegment = (_id, _user, buffer) => this.fragments.push(new Uint8Array(buffer));

    const dOps = new BoxParser.box.dOps();
    Object.assign(dOps, {
      Version: 0,
      OutputChannelCount: config.channels,
      PreSkip: config.preSkip,
      InputSampleRate: config.sampleRate,
      OutputGain: 0,
      // Family 0: mono or stereo, no mapping table.
      ChannelMappingFamily: 0,
    });

    this.trackId = file.addTrack({
      type: 'Opus',
      hdlr: 'soun',
      timescale: CMAFAudioMuxer.TIMESCALE,
      samplerate: CMAFAudioMuxer.TIMESCALE,
      channel_count: config.channels,
      samplesize: 16,
      description: dOps,
    }) as number;

    file.setSegmentOptions(this.trackId, undefined, { nbSamplesPerFragment: 1 });

    const initSeg = file.initializeSegmentation();
    file.start();
    this.onInit(new Uint8Array(initSeg.buffer));
  }

  addAudioChunk(chunk: AudioChunk): void {
    if (!this.file || this.trackId === null) return;

    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const dts = Math.round((chunk.timestamp * CMAFAudioMuxer.TIMESCALE) / 1_000_000);
    // Without a duration, assume the 20 ms packets WebCodecs encodes by default.
    const durationUs = chunk.duration ?? CMAFAudioMuxer.DEFAULT_PACKET_US;
    const duration = Math.round((durationUs * CMAFAudioMuxer.TIMESCALE) / 1_000_000);

    if (this.fragments.length === 0) this.segmentStart = chunk.timestamp;
    // Every Opus packet decodes on its own. mp4box writes its fragment synchronously.
    this.file.addSample(this.trackId, data, { duration, cts: dts, dts, is_sync: true });
    if (this.fragments.length < this.chunksPerSegment) return;

    const size = this.fragments.reduce((sum, f) => sum + f.byteLength, 0);
    const joined = new Uint8Array(size);
    let offset = 0;
    for (const fragment of this.fragments) {
      joined.set(fragment, offset);
      offset += fragment.byteLength;
    }
    this.fragments = [];
    this.onSegment({ data: joined, isKey: true, timestamp: this.segmentStart });
  }
}
