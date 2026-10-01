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
import { createFile, MP4BoxBuffer } from 'mp4box'
import type { BoxParser, Movie, Sample } from 'mp4box'
import { CMAFAudioMuxer, CMAFMuxer, opusPreSkip, type AudioChunk, type SegmentEvent } from '../src/cmaf-muxer'

const PACKET_US = 20_000
const FRAME_US = 100_000

/** A 20 ms Opus packet stand-in: the muxer only copies the bytes. */
function packet(index: number, duration: number | null = PACKET_US, size = 3): AudioChunk {
  const bytes = new Uint8Array(size).fill(index & 0xff)
  bytes[0] = 0xf8
  return {
    byteLength: bytes.byteLength,
    copyTo: (dest: AllowSharedBufferSource) => (dest as Uint8Array).set(bytes),
    timestamp: index * PACKET_US,
    duration,
  }
}

function mux(packets: number, duration: number | null = PACKET_US) {
  const muxer = new CMAFAudioMuxer(5)
  let init: Uint8Array | undefined
  const segments: SegmentEvent[] = []
  muxer.onInit = (moov) => (init = moov)
  muxer.onSegment = (evt) => segments.push(evt)
  muxer.init({ sampleRate: 48000, channels: 1, preSkip: 312 })
  for (let i = 0; i < packets; i++) muxer.addAudioChunk(packet(i, duration))
  return { init: init!, segments }
}

/** Parses init + fragments back with mp4box, returning the movie info, every sample and every moof. */
function parse(parts: Uint8Array[]): {
  info: Movie
  samples: Sample[]
  moofs: InstanceType<typeof BoxParser.box.moof>[]
} {
  const file = createFile()
  let info: Movie | undefined
  const samples: Sample[] = []
  file.onReady = (movie) => {
    info = movie
    file.setExtractionOptions(movie.tracks[0]!.id, null, { nbSamples: 1000 })
    file.start()
  }
  file.onSamples = (_id, _user, got) => samples.push(...got)
  let offset = 0
  for (const part of parts) {
    const buffer = MP4BoxBuffer.fromArrayBuffer(part.slice().buffer, offset)
    offset += part.byteLength
    file.appendBuffer(buffer)
  }
  file.flush()
  return { info: info!, samples, moofs: file.moofs }
}

/**
 * Bytes still held (JS heap plus ArrayBuffers) after muxing `count` chunks and a full GC. The
 * first 1000 chunks run before the baseline, so one-time costs (init segment, compiled code)
 * are not counted. The test run exposes `gc` (vitest.config.ts); ArrayBuffers are freed after
 * the collection itself, hence the pauses between collections.
 */
async function retainedBytes(count: number, add: (index: number) => void): Promise<number> {
  const WARM_UP = 1000
  const used = async () => {
    for (let i = 0; i < 3; i++) {
      gc!()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const { heapUsed, arrayBuffers } = process.memoryUsage()
    return heapUsed + arrayBuffers
  }
  for (let i = 0; i < WARM_UP; i++) add(i)
  const before = await used()
  for (let i = WARM_UP; i < WARM_UP + count; i++) add(i)
  return (await used()) - before
}

describe('CMAFAudioMuxer', () => {
  it('writes an Opus track with its rate, channels and pre-skip', () => {
    const { init } = mux(0)
    const { info } = parse([init])
    const track = info.tracks[0]!
    expect(track.codec).toBe('Opus')
    expect(track.timescale).toBe(48000)
    expect(track.audio).toMatchObject({ sample_rate: 48000, channel_count: 1 })
    expect(info.isFragmented).toBe(true)
  })

  it('hands out 5 packets per segment, timed by the first', () => {
    const { init, segments } = mux(10)
    expect(segments.map((s) => s.timestamp)).toEqual([0, 5 * PACKET_US])
    expect(segments.every((s) => s.isKey)).toBe(true)

    const { samples } = parse([init, ...segments.map((s) => s.data)])
    expect(samples.map((s) => s.dts)).toEqual(Array.from({ length: 10 }, (_, i) => i * 960))
    expect(samples.every((s) => s.duration === 960 && s.is_sync)).toBe(true)
  })

  it('times a packet without a duration as 20 ms', () => {
    const { init, segments } = mux(5, null)
    const { samples } = parse([init, ...segments.map((s) => s.data)])
    expect(samples.map((s) => s.duration)).toEqual([960, 960, 960, 960, 960])
  })

  it('holds back a segment until it has 5 packets', () => {
    expect(mux(4).segments).toEqual([])
  })

  it('writes one fragment per packet, numbered, with the packet bytes', () => {
    const { init, segments } = mux(10)
    const { samples, moofs } = parse([init, ...segments.map((s) => s.data)])
    expect(moofs.map((m) => m.mfhd.sequence_number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(samples.map((s) => s.size)).toEqual(Array(10).fill(3))
    expect(samples.map((s) => [...s.data!])).toEqual(Array.from({ length: 10 }, (_, i) => [0xf8, i, i]))
  })

  it('carries each packet decode time in tfdt, from the first packet, across a gap', () => {
    const muxer = new CMAFAudioMuxer(1)
    let init: Uint8Array | undefined
    const segments: SegmentEvent[] = []
    muxer.onInit = (moov) => (init = moov)
    muxer.onSegment = (evt) => segments.push(evt)
    muxer.init({ sampleRate: 48000, channels: 1, preSkip: 312 })
    for (const index of [50, 51, 60]) muxer.addAudioChunk(packet(index))
    const { moofs } = parse([init!, ...segments.map((s) => s.data)])
    expect(moofs.map((m) => m.trafs[0]!.tfdt.baseMediaDecodeTime)).toEqual([0, 960, 10 * 960])
    expect(segments.map((s) => s.timestamp)).toEqual([50, 51, 60].map((i) => i * PACKET_US))
  })

  it('does not hold on to muxed packets', async () => {
    const muxer = new CMAFAudioMuxer(5)
    muxer.init({ sampleRate: 48000, channels: 1, preSkip: 312 })
    // 20 000 packets of 1000 bytes: 20 MB of payload.
    const retained = await retainedBytes(20_000, (i) => muxer.addAudioChunk(packet(i, PACKET_US, 1000)))
    expect(retained).toBeLessThan(4_000_000)
  })
})

describe('opusPreSkip', () => {
  it('reads the pre-skip from an OpusHead', () => {
    const head = new Uint8Array(19)
    head.set(new TextEncoder().encode('OpusHead'))
    head[8] = 1
    head[9] = 1
    head[10] = 0x38 // 312, little-endian
    head[11] = 0x01
    expect(opusPreSkip(head)).toBe(312)
    expect(opusPreSkip(head.buffer)).toBe(312)
  })

  it('is 0 without a valid header', () => {
    expect(opusPreSkip(undefined)).toBe(0)
    expect(opusPreSkip(new Uint8Array(19))).toBe(0)
  })
})

describe('CMAFMuxer', () => {
  // avcC (ISO/IEC 14496-15 §5.3.3.1): Constrained Baseline 3.0, 4-byte NAL lengths, one SPS, one PPS.
  const SPS = [0x67, 0x42, 0xc0, 0x1e, 0xda, 0x01, 0x40, 0x16, 0xe8, 0x40]
  const PPS = [0x68, 0xce, 0x3c, 0x80]
  const AVCC = new Uint8Array([1, 0x42, 0xc0, 0x1e, 0xff, 0xe1, 0, SPS.length, ...SPS, 1, 0, PPS.length, ...PPS])
  const config: EncodedVideoChunkMetadata = { decoderConfig: { codec: 'avc1.42c01e', description: AVCC.buffer } }

  const chunk = (type: 'key' | 'delta'): EncodedVideoChunk =>
    ({ type, timestamp: 0, duration: 100_000, byteLength: 1, copyTo: () => {} }) as unknown as EncodedVideoChunk

  /** A 10 fps frame stand-in: a 4-byte NAL length and a 2-byte NAL unit. */
  function frame(index: number, type: 'key' | 'delta', duration: number | null = FRAME_US, size = 6) {
    const bytes = new Uint8Array(size).fill(index & 0xff)
    bytes.set([0, 0, 0, size - 4, type === 'key' ? 0x65 : 0x41])
    return {
      type,
      timestamp: index * FRAME_US,
      duration,
      byteLength: bytes.byteLength,
      copyTo: (dest: AllowSharedBufferSource) => (dest as Uint8Array).set(bytes),
    } as unknown as EncodedVideoChunk
  }

  function muxVideo(types: ('key' | 'delta')[], duration: number | null = FRAME_US) {
    const muxer = new CMAFMuxer({ width: 1280, height: 720, frameDurationUs: 50_000 })
    const inits: Uint8Array[] = []
    const segments: SegmentEvent[] = []
    muxer.onInit = (moov) => inits.push(moov)
    muxer.onSegment = (evt) => segments.push(evt)
    types.forEach((type, i) => muxer.addVideoChunk(frame(i, type, duration), type === 'key' ? config : undefined))
    return { muxer, inits, segments }
  }

  it('waits for a keyframe with a decoder config before emitting anything', () => {
    const muxer = new CMAFMuxer({ width: 1280, height: 720, frameDurationUs: 100_000 })
    const out: string[] = []
    muxer.onInit = () => out.push('init')
    muxer.onSegment = () => out.push('segment')
    muxer.addVideoChunk(chunk('delta'))
    muxer.addVideoChunk(chunk('key'))
    expect(out).toEqual([])
    expect(muxer.initialized).toBe(false)
  })

  it('initializes from the first keyframe with the configured size', () => {
    const { muxer, inits } = muxVideo(['key', 'delta'])
    expect(muxer.initialized).toBe(true)
    expect(inits).toHaveLength(1)
    const { info } = parse([inits[0]!])
    const track = info.tracks[0]!
    expect(track.codec).toBe('avc1.42c01e')
    expect(track.timescale).toBe(CMAFMuxer.TIMESCALE)
    expect(track.video).toMatchObject({ width: 1280, height: 720 })
    expect(info.isFragmented).toBe(true)
  })

  it('writes one fragment per frame: sync keyframes, non-sync deltas, decode times from the first', () => {
    const { inits, segments } = muxVideo(['key', 'delta', 'delta', 'key', 'delta'])
    expect(segments.map((s) => [s.isKey, s.timestamp])).toEqual([
      [true, 0],
      [false, FRAME_US],
      [false, 2 * FRAME_US],
      [true, 3 * FRAME_US],
      [false, 4 * FRAME_US],
    ])
    const { samples, moofs } = parse([inits[0]!, ...segments.map((s) => s.data)])
    expect(moofs.map((m) => m.mfhd.sequence_number)).toEqual([1, 2, 3, 4, 5])
    expect(moofs.map((m) => m.trafs[0]!.tfdt.baseMediaDecodeTime)).toEqual([0, 9000, 18000, 27000, 36000])
    expect(samples.map((s) => s.is_sync)).toEqual([true, false, false, true, false])
    // sample_depends_on: 2 = does not depend on others (I frame), 1 = depends on others.
    expect(samples.map((s) => s.depends_on)).toEqual([2, 1, 1, 2, 1])
    expect(samples.every((s) => s.duration === 9000 && s.cts === s.dts)).toBe(true)
    expect(samples.map((s) => [...s.data!])).toEqual([
      [0, 0, 0, 2, 0x65, 0],
      [0, 0, 0, 2, 0x41, 1],
      [0, 0, 0, 2, 0x41, 2],
      [0, 0, 0, 2, 0x65, 3],
      [0, 0, 0, 2, 0x41, 4],
    ])
  })

  it.each([null, 0])('times a frame of duration %s by frameDurationUs', (duration) => {
    // Chrome's encoder reports 0 for a frame created without a duration (canvas, capture).
    const { inits, segments } = muxVideo(['key', 'delta'], duration)
    const { samples } = parse([inits[0]!, ...segments.map((s) => s.data)])
    expect(samples.map((s) => s.duration)).toEqual([4500, 4500])
  })

  it('does not hold on to muxed frames', async () => {
    const muxer = new CMAFMuxer({ width: 1280, height: 720, frameDurationUs: FRAME_US })
    // 20 000 frames of 1000 bytes, a keyframe every 10: 20 MB of payload.
    const retained = await retainedBytes(20_000, (i) => {
      const type = i % 10 === 0 ? 'key' : 'delta'
      muxer.addVideoChunk(frame(i, type, FRAME_US, 1000), type === 'key' ? config : undefined)
    })
    expect(retained).toBeLessThan(4_000_000)
  })
})
