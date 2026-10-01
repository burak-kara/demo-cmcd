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

import type { VideoTrackPipeline } from '@demo-cmcd/media';
import { logger } from 'moqtail';
import FrameClockWorker from './frame-clock.worker?worker';

export interface Capture {
  stop(): void;
}

/**
 * Reads `track`'s frames until stopped; each frame is handed to `onFrame`, which closes it.
 * `onEnded` runs when the track ends (the browser's "Stop sharing"), not after `stop()`.
 */
function readFrames(
  track: MediaStreamTrack,
  onFrame: (frame: VideoFrame) => void,
  onEnded?: () => void,
): Capture {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let running = true;
  const read = async () => {
    while (running) {
      const { value, done } = await reader.read();
      if (done) {
        if (running) onEnded?.();
        return;
      }
      onFrame(value);
    }
  };
  read().catch(error => logger.warn('publisher', `reading ${track.kind} frames failed`, error));
  return {
    stop: () => {
      running = false;
      reader.cancel().catch(error => logger.debug('publisher', 'cancel failed', error));
    },
  };
}

export interface CaptureOptions {
  pipeline: VideoTrackPipeline;
  track: MediaStreamTrack;
  width: number;
  height: number;
  keyframeEvery: number;
  /** Draws each frame on a canvas first: scales it to width × height. */
  redraw: boolean;
  /** Stamps the wall-clock time (needs `redraw`). */
  embedTimestamp: boolean;
}

/** Encodes each captured frame as it arrives: for sources with a steady frame rate (camera). */
export function startCapture(options: CaptureOptions): Capture {
  const { pipeline, width, height } = options;
  const canvas = options.redraw ? new OffscreenCanvas(width, height) : null;
  const ctx = canvas?.getContext('2d') ?? null;
  let frameCount = 0;
  return readFrames(options.track, frame => {
    const keyFrame = frameCount++ % options.keyframeEvery === 0;
    if (!canvas || !ctx) {
      pipeline.encode(frame, keyFrame);
      frame.close();
      return;
    }
    ctx.drawImage(frame, 0, 0, width, height);
    if (options.embedTimestamp) drawTimestamp(ctx, width, height);
    const out = new VideoFrame(canvas, { timestamp: frame.timestamp, alpha: 'discard' });
    frame.close();
    pipeline.encode(out, keyFrame);
    out.close();
  });
}

export interface PacedCaptureOptions {
  pipeline: VideoTrackPipeline;
  track: MediaStreamTrack;
  width: number;
  height: number;
  fps: number;
  keyframeEvery: number;
  /** Stamps the wall-clock time. */
  embedTimestamp: boolean;
  /** Called once, with the first captured frame: media time 0. */
  onFirstFrame?: () => void;
  /** Called when the track ends; the capture has stopped encoding. */
  onEnded?: () => void;
}

/**
 * Encodes the latest captured frame on each tick of a worker clock, from the first captured
 * frame on: for screen share, whose track delivers frames only when the content changes. A
 * still screen then still yields `fps` frames and a keyframe every `keyframeEvery` frames, so a
 * viewer that joins at a group start can begin playing.
 */
export function startPacedCapture(options: PacedCaptureOptions): Capture {
  const { pipeline, width, height, fps, keyframeEvery } = options;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('screen capture: no 2D canvas context');
  const frameDurationUs = Math.round(1_000_000 / fps);
  let latest: VideoFrame | null = null;
  let clock: Worker | null = null;
  let started = false;
  let stopped = false;
  // The clock skips indexes after a suspension: key on entering a new GOP, not on a multiple.
  let gop = -1;

  const startClock = () => {
    clock = new FrameClockWorker();
    clock.onmessage = (e: MessageEvent<number>) => {
      if (stopped || !latest) return;
      const index = e.data;
      ctx.drawImage(latest, 0, 0, width, height);
      if (options.embedTimestamp) drawTimestamp(ctx, width, height);
      // Media time follows the tick index, as in TestPattern.
      const out = new VideoFrame(canvas, {
        timestamp: Math.round((index * 1_000_000) / fps),
        duration: frameDurationUs,
        alpha: 'discard',
      });
      const keyFrame = Math.floor(index / keyframeEvery) !== gop;
      gop = Math.floor(index / keyframeEvery);
      pipeline.encode(out, keyFrame);
      out.close();
    };
    clock.postMessage({ fps });
  };
  const halt = () => {
    stopped = true;
    clock?.terminate();
    clock = null;
    latest?.close();
    latest = null;
  };

  const reading = readFrames(
    options.track,
    frame => {
      if (stopped) {
        frame.close();
        return;
      }
      latest?.close();
      latest = frame;
      if (started) return;
      started = true;
      options.onFirstFrame?.();
      startClock();
    },
    () => {
      halt();
      options.onEnded?.();
    },
  );
  return {
    stop: () => {
      reading.stop();
      halt();
    },
  };
}

/** Stamps the wall-clock time (ISO 8601) in the bottom-right corner. */
export function drawTimestamp(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  w: number,
  h: number,
): void {
  const ts = new Date().toISOString();
  ctx.save();
  ctx.font = 'bold 16px monospace';
  ctx.textBaseline = 'bottom';
  const margin = 8;
  const pad = 6;
  const metrics = ctx.measureText(ts);
  const bw = metrics.width + pad * 2;
  const bh = 24;
  const bx = w - bw - margin;
  const by = h - bh - margin;
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fillRect(bx, by, bw, bh);
  ctx.fillStyle = '#ffffff';
  ctx.fillText(ts, bx + pad, h - margin);
  ctx.restore();
}
