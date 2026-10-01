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

import type { AudioTrackPipeline } from '@demo-cmcd/media';
import { OPUS_FRAME_US, SILENT_AUDIO_CONFIG } from './encoding';
import FrameClockWorker from './frame-clock.worker?worker';

/** Clock rate: one object of silence per tick. */
export const SILENT_AUDIO_TICK_HZ = 10;
/** 20 ms Opus packets per tick, and so per object. */
export const SILENT_AUDIO_PACKETS_PER_TICK = 1_000_000 / OPUS_FRAME_US / SILENT_AUDIO_TICK_HZ;
/** Samples per channel encoded on each tick. */
export const SILENT_AUDIO_FRAMES_PER_TICK = SILENT_AUDIO_CONFIG.sampleRate / SILENT_AUDIO_TICK_HZ;

/** Media time of tick `index`, in microseconds: the timeline starts at 0 with the first tick. */
export function silentAudioTimestampUs(index: number): number {
  return Math.round((index * 1_000_000) / SILENT_AUDIO_TICK_HZ);
}

/**
 * A silent Opus track for a source without audio, paced by its own worker clock (not throttled
 * in hidden tabs) so it keeps a hidden viewer playing. Media time follows the tick index and
 * starts at 0 when `start()` is called: the muxer rebases to its first sample, so call it with
 * the source's first video frame to keep both tracks on one timeline.
 */
export class SilentAudio {
  readonly #audio: AudioTrackPipeline;
  #clock: Worker | null = null;
  #stopped = false;

  constructor(audio: AudioTrackPipeline) {
    this.#audio = audio;
  }

  start(): void {
    if (this.#stopped || this.#clock) return;
    const audio = this.#audio;
    // AudioData copies its input, so one zeroed buffer serves every tick.
    const silence = new Float32Array(
      SILENT_AUDIO_FRAMES_PER_TICK * SILENT_AUDIO_CONFIG.numberOfChannels,
    );
    const clock = new FrameClockWorker();
    this.#clock = clock;
    clock.onmessage = (e: MessageEvent<number>) => {
      // An encoder that failed is closed; the error callback has logged it.
      if (this.#stopped || !audio.ready) return;
      const samples = new AudioData({
        format: 'f32-planar',
        sampleRate: SILENT_AUDIO_CONFIG.sampleRate,
        numberOfChannels: SILENT_AUDIO_CONFIG.numberOfChannels,
        numberOfFrames: SILENT_AUDIO_FRAMES_PER_TICK,
        timestamp: silentAudioTimestampUs(e.data),
        data: silence,
      });
      audio.encode(samples);
      samples.close();
    };
    clock.postMessage({ fps: SILENT_AUDIO_TICK_HZ });
  }

  stop(): void {
    this.#stopped = true;
    this.#clock?.terminate();
    this.#clock = null;
  }
}
