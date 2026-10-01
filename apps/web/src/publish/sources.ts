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

export interface Capture {
  stop(): void;
}

/** Reads `track`'s frames until stopped; each frame is handed to `onFrame`, which closes it. */
function readFrames(track: MediaStreamTrack, onFrame: (frame: VideoFrame) => void): Capture {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let running = true;
  const read = async () => {
    while (running) {
      const { value, done } = await reader.read();
      if (done) return;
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
