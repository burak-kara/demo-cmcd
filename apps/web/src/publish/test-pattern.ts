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

import type { AudioTrackPipeline, VideoTrackPipeline } from '@demo-cmcd/media';
import { logger } from 'moqtail';
import { SILENT_AUDIO_CONFIG } from './encoding';
import FrameClockWorker from './frame-clock.worker?worker';

export interface TestPatternOptions {
  width: number;
  height: number;
  fps: number;
  keyframeEvery: number;
  /** Drawn on the pattern: the namespace. */
  label: string;
  video: VideoTrackPipeline;
  /** The silent audio track, encoded on each tick; null publishes video only. */
  audio: AudioTrackPipeline | null;
  /** Audio frames (samples per channel) encoded on each tick. */
  framesPerTick: number;
}

/**
 * The Test Source: a canvas pattern with the wall-clock time, and silent audio. Frames are
 * paced by a worker clock: page timers are throttled to ~1 Hz while the tab is hidden or
 * occluded, which would starve every viewer.
 */
export class TestPattern {
  /** The canvas stream, for the local preview. */
  readonly stream: MediaStream;
  readonly #options: TestPatternOptions;
  readonly #canvas: HTMLCanvasElement;
  #clock: Worker | null = null;
  #stopped = false;

  constructor(options: TestPatternOptions) {
    this.#options = options;
    this.#canvas = document.createElement('canvas');
    this.#canvas.width = options.width;
    this.#canvas.height = options.height;
    this.stream = this.#canvas.captureStream(options.fps);
  }

  start(): void {
    const { width, height, fps, keyframeEvery, label, video, audio, framesPerTick } = this.#options;
    const canvas = this.#canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('test source: no 2D canvas context');
    logger.log('publisher', 'test source started');

    const favicon = new Image();
    favicon.src = `${import.meta.env.BASE_URL}favicon.svg`;

    const frameDurationUs = Math.round(1_000_000 / fps);
    // AudioData copies its input, so one zeroed buffer serves every tick.
    const silence = new Float32Array(
      audio ? framesPerTick * SILENT_AUDIO_CONFIG.numberOfChannels : 0,
    );
    const clock = new FrameClockWorker();
    this.#clock = clock;
    clock.onmessage = (e: MessageEvent<number>) => {
      if (this.#stopped) return;
      const frameIndex = e.data;

      const now = performance.now();
      // Media time follows the frame index, so a late frame does not open a gap in the
      // timeline. Wall-clock time travels separately in the LOC Timestamp.
      const ts = Math.round((frameIndex * 1_000_000) / fps);

      ctx.fillStyle = '#0f0f1a';
      ctx.fillRect(0, 0, width, height);

      const hue = (now / 50) % 360;
      ctx.fillStyle = `hsl(${hue}, 80%, 40%)`;
      ctx.fillRect(0, height - 8, width, 8);

      const cellSize = 40;
      ctx.strokeStyle = '#1e2a4a';
      ctx.lineWidth = 1;
      for (let x = 0; x < width; x += cellSize) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
      for (let y = 0; y < height; y += cellSize) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }

      ctx.fillStyle = '#e2e8f0';
      ctx.font = 'bold 28px monospace';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 40, height / 2 - 24);

      ctx.fillStyle = '#60a5fa';
      ctx.font = '20px monospace';
      ctx.fillText(new Date().toISOString(), 40, height / 2 + 16);

      if (favicon.complete && favicon.naturalWidth > 0) {
        const gridCols = Math.floor(width / cellSize);
        const gridRows = Math.floor(height / cellSize);
        const imgH = 12 * cellSize;
        const imgW = Math.round(imgH * (1805 / 3197));
        const imgX = (gridCols - 2) * cellSize - imgW;
        const imgY = Math.floor((gridRows - 12) / 2) * cellSize;
        ctx.drawImage(favicon, imgX, imgY, imgW, imgH);
      }

      const isKey = frameIndex % keyframeEvery === 0;
      const frame = new VideoFrame(canvas, {
        timestamp: ts,
        duration: frameDurationUs,
        alpha: 'discard',
      });
      video.encode(frame, isKey);
      frame.close();

      // The tick's audio, on the same media timestamp, so audio and video never drift.
      // An encoder that failed is closed; the error callback has logged it.
      if (audio?.ready) {
        const samples = new AudioData({
          format: 'f32-planar',
          sampleRate: SILENT_AUDIO_CONFIG.sampleRate,
          numberOfChannels: SILENT_AUDIO_CONFIG.numberOfChannels,
          numberOfFrames: framesPerTick,
          timestamp: ts,
          data: silence,
        });
        audio.encode(samples);
        samples.close();
      }
    };
    clock.postMessage({ fps });
  }

  /** Stops the clock and the preview stream. */
  stop(): void {
    this.#stopped = true;
    this.#clock?.terminate();
    this.#clock = null;
    for (const track of this.stream.getTracks()) track.stop();
  }
}
