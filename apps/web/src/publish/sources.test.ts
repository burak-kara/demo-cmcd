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

import { startPacedCapture } from './sources';

/** A frame from the capture track. */
class CapturedFrame {
  closed = false;
  close() {
    this.closed = true;
  }
}

type ReadResult = { done: true; value?: undefined } | { done: false; value: CapturedFrame };

/** The capture track's reader: `push` delivers a frame, `end` ends the track. */
class FakeReader {
  readonly #queue: ReadResult[] = [];
  #waiting: ((result: ReadResult) => void) | null = null;
  cancelled = false;

  read(): Promise<ReadResult> {
    const next = this.#queue.shift();
    if (next) return Promise.resolve(next);
    return new Promise(resolve => (this.#waiting = resolve));
  }
  cancel(): Promise<void> {
    this.cancelled = true;
    this.#deliver({ done: true });
    return Promise.resolve();
  }
  push(frame: CapturedFrame) {
    this.#deliver({ done: false, value: frame });
  }
  end() {
    this.#deliver({ done: true });
  }
  #deliver(result: ReadResult) {
    const waiting = this.#waiting;
    this.#waiting = null;
    if (waiting) waiting(result);
    else this.#queue.push(result);
  }
}

/** Lets the frame reader loop run. */
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('startPacedCapture', () => {
  let reader: FakeReader;
  const drawn: unknown[] = [];
  const encoded: Array<{ timestamp: number; duration: number; keyFrame: boolean }> = [];
  const outputs: Array<{ closed: boolean }> = [];
  const pipeline = {
    encode: vi.fn((frame: { timestamp: number; duration: number }, keyFrame: boolean) => {
      encoded.push({ timestamp: frame.timestamp, duration: frame.duration, keyFrame });
    }),
  };

  beforeEach(() => {
    clocks.length = 0;
    drawn.length = 0;
    encoded.length = 0;
    outputs.length = 0;
    pipeline.encode.mockClear();
    reader = new FakeReader();
    vi.stubGlobal(
      'MediaStreamTrackProcessor',
      class {
        readable = { getReader: () => reader };
      },
    );
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return { drawImage: (image: unknown) => drawn.push(image) };
        }
      },
    );
    vi.stubGlobal(
      'VideoFrame',
      class {
        timestamp: number;
        duration: number;
        closed = false;
        constructor(_source: unknown, init: { timestamp: number; duration: number }) {
          this.timestamp = init.timestamp;
          this.duration = init.duration;
          outputs.push(this);
        }
        close() {
          this.closed = true;
        }
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const start = (options: { onFirstFrame?: () => void; onEnded?: () => void } = {}) =>
    startPacedCapture({
      pipeline: pipeline as never,
      track: { kind: 'video' } as MediaStreamTrack,
      width: 1920,
      height: 1080,
      fps: 30,
      keyframeEvery: 60,
      embedTimestamp: false,
      ...options,
    });

  it('starts the clock with the first captured frame', async () => {
    const onFirstFrame = vi.fn();
    start({ onFirstFrame });
    await flush();
    expect(clocks).toHaveLength(0);
    expect(onFirstFrame).not.toHaveBeenCalled();

    reader.push(new CapturedFrame());
    reader.push(new CapturedFrame());
    await flush();
    expect(clocks).toHaveLength(1);
    expect(clocks[0]?.posted).toEqual([{ fps: 30 }]);
    expect(onFirstFrame).toHaveBeenCalledTimes(1);
    expect(pipeline.encode).not.toHaveBeenCalled();
  });

  it('encodes a still screen on every tick, with a keyframe every keyframeEvery ticks', async () => {
    start();
    const frame = new CapturedFrame();
    reader.push(frame);
    await flush();
    for (let i = 0; i <= 120; i++) clocks[0]?.tick(i);

    expect(encoded).toHaveLength(121);
    expect(drawn.every(image => image === frame)).toBe(true);
    expect(encoded[1]).toEqual({ timestamp: 33_333, duration: 33_333, keyFrame: false });
    expect(encoded[120]?.timestamp).toBe(4_000_000);
    expect(encoded.flatMap((e, i) => (e.keyFrame ? [i] : []))).toEqual([0, 60, 120]);
    expect(outputs.every(o => o.closed)).toBe(true);
    expect(frame.closed).toBe(false);
  });

  it('sends a keyframe when the clock skips past a keyframe index', async () => {
    start();
    reader.push(new CapturedFrame());
    await flush();
    for (const i of [0, 1, 75, 76]) clocks[0]?.tick(i);
    expect(encoded.map(e => e.keyFrame)).toEqual([true, false, true, false]);
  });

  it('encodes the latest captured frame and closes the one it replaces', async () => {
    start();
    const first = new CapturedFrame();
    const second = new CapturedFrame();
    reader.push(first);
    await flush();
    clocks[0]?.tick(0);
    reader.push(second);
    await flush();
    clocks[0]?.tick(1);
    expect(drawn).toEqual([first, second]);
    expect(first.closed).toBe(true);
    expect(second.closed).toBe(false);
  });

  it('stops encoding and reports when the track ends', async () => {
    const onEnded = vi.fn();
    start({ onEnded });
    const frame = new CapturedFrame();
    reader.push(frame);
    await flush();
    reader.end();
    await flush();
    expect(clocks[0]?.terminated).toBe(true);
    expect(frame.closed).toBe(true);
    expect(onEnded).toHaveBeenCalledTimes(1);
    clocks[0]?.tick(0);
    expect(pipeline.encode).not.toHaveBeenCalled();
  });

  it('stops the clock and the reader on stop, without reporting a track end', async () => {
    const onEnded = vi.fn();
    const capture = start({ onEnded });
    const frame = new CapturedFrame();
    reader.push(frame);
    await flush();
    capture.stop();
    await flush();
    expect(clocks[0]?.terminated).toBe(true);
    expect(reader.cancelled).toBe(true);
    expect(frame.closed).toBe(true);
    expect(onEnded).not.toHaveBeenCalled();
    clocks[0]?.tick(0);
    expect(pipeline.encode).not.toHaveBeenCalled();
  });
});
