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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const clocks = vi.hoisted(
  () => [] as Array<{ posted: unknown[]; terminated: boolean; tick(i: number): void }>,
);

vi.mock('./frame-clock.worker?worker', () => ({
  default: class FakeClock {
    onmessage: ((e: MessageEvent<number>) => void) | null = null;
    posted: unknown[] = [];
    terminated = false;
    constructor() {
      clocks.push(this);
    }
    postMessage(message: unknown) {
      this.posted.push(message);
    }
    terminate() {
      this.terminated = true;
    }
    tick(index: number) {
      this.onmessage?.({ data: index } as MessageEvent<number>);
    }
  },
}));

import {
  SILENT_AUDIO_FRAMES_PER_TICK,
  SILENT_AUDIO_PACKETS_PER_TICK,
  SILENT_AUDIO_TICK_HZ,
  SilentAudio,
  silentAudioTimestampUs,
} from './silent-audio';

describe('silent audio arithmetic', () => {
  it('encodes five 20 ms packets, 100 ms, per tick', () => {
    expect(SILENT_AUDIO_TICK_HZ).toBe(10);
    expect(SILENT_AUDIO_PACKETS_PER_TICK).toBe(5);
    expect(SILENT_AUDIO_FRAMES_PER_TICK).toBe(4800);
  });

  it('derives media time from the tick index', () => {
    expect(silentAudioTimestampUs(0)).toBe(0);
    expect(silentAudioTimestampUs(1)).toBe(100_000);
    expect(silentAudioTimestampUs(25)).toBe(2_500_000);
  });
});

describe('SilentAudio', () => {
  const encoded: Array<{ timestamp: number; numberOfFrames: number; closed: boolean }> = [];
  const pipeline = { ready: true, encode: vi.fn() };

  beforeEach(() => {
    clocks.length = 0;
    encoded.length = 0;
    pipeline.ready = true;
    pipeline.encode.mockClear();
    vi.stubGlobal(
      'AudioData',
      class {
        timestamp: number;
        numberOfFrames: number;
        closed = false;
        constructor(init: { timestamp: number; numberOfFrames: number }) {
          this.timestamp = init.timestamp;
          this.numberOfFrames = init.numberOfFrames;
          encoded.push(this);
        }
        close() {
          this.closed = true;
        }
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const create = () => new SilentAudio(pipeline as never);

  it('runs a 10 Hz clock and encodes 100 ms of silence per tick, timestamped by tick', () => {
    create().start();
    const [clock] = clocks;
    expect(clock?.posted).toEqual([{ fps: 10 }]);
    clock?.tick(0);
    clock?.tick(3);
    expect(encoded.map(d => d.timestamp)).toEqual([0, 300_000]);
    expect(encoded.every(d => d.numberOfFrames === 4800 && d.closed)).toBe(true);
    expect(pipeline.encode).toHaveBeenCalledTimes(2);
  });

  it('starts once', () => {
    const audio = create();
    audio.start();
    audio.start();
    expect(clocks).toHaveLength(1);
  });

  it('skips ticks while the encoder is not ready', () => {
    create().start();
    pipeline.ready = false;
    clocks[0]?.tick(0);
    expect(pipeline.encode).not.toHaveBeenCalled();
  });

  it('stops the clock and ignores later ticks', () => {
    const audio = create();
    audio.start();
    audio.stop();
    expect(clocks[0]?.terminated).toBe(true);
    clocks[0]?.tick(1);
    expect(pipeline.encode).not.toHaveBeenCalled();
  });

  it('does not start after stop', () => {
    const audio = create();
    audio.stop();
    audio.start();
    expect(clocks).toHaveLength(0);
  });
});
