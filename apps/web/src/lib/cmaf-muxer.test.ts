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

import { describe, expect, it } from 'vitest';
import { createFile, MP4BoxBuffer } from 'mp4box';
import type { Movie, Sample } from 'mp4box';
import { CMAFAudioMuxer, opusPreSkip, type AudioChunk, type SegmentEvent } from './cmaf-muxer';

const PACKET_US = 20_000;

/** A 20 ms Opus packet stand-in: the muxer only copies the bytes. */
function packet(index: number, duration: number | null = PACKET_US): AudioChunk {
  const bytes = new Uint8Array([0xf8, index & 0xff, 0xfe]);
  return {
    byteLength: bytes.byteLength,
    copyTo: (dest: AllowSharedBufferSource) => (dest as Uint8Array).set(bytes),
    timestamp: index * PACKET_US,
    duration,
  };
}

function mux(packets: number, duration: number | null = PACKET_US) {
  const muxer = new CMAFAudioMuxer(5);
  let init: Uint8Array | undefined;
  const segments: SegmentEvent[] = [];
  muxer.onInit = moov => (init = moov);
  muxer.onSegment = evt => segments.push(evt);
  muxer.init({ sampleRate: 48000, channels: 1, preSkip: 312 });
  for (let i = 0; i < packets; i++) muxer.addAudioChunk(packet(i, duration));
  return { init: init!, segments };
}

/** Parses init + fragments back with mp4box, returning the movie info and every sample. */
function parse(parts: Uint8Array[]): { info: Movie; samples: Sample[] } {
  const file = createFile();
  let info: Movie | undefined;
  const samples: Sample[] = [];
  file.onReady = movie => {
    info = movie;
    file.setExtractionOptions(movie.tracks[0]!.id, null, { nbSamples: 1000 });
    file.start();
  };
  file.onSamples = (_id, _user, got) => samples.push(...got);
  let offset = 0;
  for (const part of parts) {
    const buffer = MP4BoxBuffer.fromArrayBuffer(part.slice().buffer, offset);
    offset += part.byteLength;
    file.appendBuffer(buffer);
  }
  file.flush();
  return { info: info!, samples };
}

describe('CMAFAudioMuxer', () => {
  it('writes an Opus track with its rate, channels and pre-skip', () => {
    const { init } = mux(0);
    const { info } = parse([init]);
    const track = info.tracks[0]!;
    expect(track.codec).toBe('Opus');
    expect(track.timescale).toBe(48000);
    expect(track.audio).toMatchObject({ sample_rate: 48000, channel_count: 1 });
    expect(info.isFragmented).toBe(true);
  });

  it('hands out 5 packets per segment, timed by the first', () => {
    const { init, segments } = mux(10);
    expect(segments.map(s => s.timestamp)).toEqual([0, 5 * PACKET_US]);
    expect(segments.every(s => s.isKey)).toBe(true);

    const { samples } = parse([init, ...segments.map(s => s.data)]);
    expect(samples.map(s => s.dts)).toEqual(Array.from({ length: 10 }, (_, i) => i * 960));
    expect(samples.every(s => s.duration === 960 && s.is_sync)).toBe(true);
  });

  it('times a packet without a duration as 20 ms', () => {
    const { init, segments } = mux(5, null);
    const { samples } = parse([init, ...segments.map(s => s.data)]);
    expect(samples.map(s => s.duration)).toEqual([960, 960, 960, 960, 960]);
  });

  it('holds back a segment until it has 5 packets', () => {
    expect(mux(4).segments).toEqual([]);
  });
});

describe('opusPreSkip', () => {
  it('reads the pre-skip from an OpusHead', () => {
    const head = new Uint8Array(19);
    head.set(new TextEncoder().encode('OpusHead'));
    head[8] = 1;
    head[9] = 1;
    head[10] = 0x38; // 312, little-endian
    head[11] = 0x01;
    expect(opusPreSkip(head)).toBe(312);
    expect(opusPreSkip(head.buffer)).toBe(312);
  });

  it('is 0 without a valid header', () => {
    expect(opusPreSkip(undefined)).toBe(0);
    expect(opusPreSkip(new Uint8Array(19))).toBe(0);
  });
});
