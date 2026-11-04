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

import type { SourceKind } from '../types';

// H.264 High Profile Level 4.0 — resolution and bitrate set at runtime from track settings
export const CAMERA_ENCODER_CONFIG_BASE: Omit<VideoEncoderConfig, 'width' | 'height' | 'bitrate'> =
  {
    codec: 'avc1.640028',
    framerate: 30,
    latencyMode: 'realtime',
    avc: { format: 'avc' },
  };

// Screen share: higher bitrate to preserve text/UI detail; resolution detected at runtime
export const SCREEN_ENCODER_CONFIG: VideoEncoderConfig = {
  codec: 'avc1.640028',
  width: 1920,
  height: 1080,
  bitrate: 4_000_000,
  framerate: 30,
  latencyMode: 'realtime',
  avc: { format: 'avc' },
};

// Test source at lower fps/bitrate — synthetic content compresses well
export const TEST_ENCODER_CONFIG: VideoEncoderConfig & { framerate: number } = {
  codec: 'avc1.640028',
  width: 1280,
  height: 720,
  bitrate: 1_000_000,
  framerate: 10,
  latencyMode: 'realtime',
  avc: { format: 'avc' },
};

/** The video track each source publishes; the local preview is labelled with the same name. */
export const VIDEO_TRACK = {
  camera: 'camera',
  screen: 'screen',
  test: 'test-video',
} as const satisfies Record<SourceKind, string>;

// Silent audio for the test and screen sources. Chrome pauses video-only media while its tab is
// hidden, but keeps playing media with an unmuted audio track, so viewers watching in a
// background tab keep playing.
export const TEST_AUDIO_TRACK = 'test-audio';
export const SCREEN_AUDIO_TRACK = 'screen-audio';
export const OPUS_FRAME_US = 20_000;
export const SILENT_AUDIO_CONFIG = {
  codec: 'opus',
  sampleRate: 48000,
  numberOfChannels: 1,
  bitrate: 32_000,
  opus: { frameDuration: OPUS_FRAME_US },
} satisfies AudioEncoderConfig & { codec: 'opus' };

/**
 * How often an unchanged catalog is published again. Viewers get the latest one with a fill of
 * the current group (MOQT draft-22 §3.5; MSF-01 §5 says Joining FETCH), so this only refreshes it
 * for caches that may have dropped it (MSF-01 §5: "after a period of time has passed such that
 * the catalog object might fall out of cache").
 */
export const CATALOG_INTERVAL_MS = 10_000;

/** Seconds between keyframes, i.e. the group duration a viewer waits for at most to join. */
export const KEYFRAME_INTERVAL_S = { camera: 2, screen: 2, test: 1 } as const;

/** Frames between keyframes for `intervalS` seconds at `fps`. */
export function keyframeEvery(fps: number, intervalS: number): number {
  return Math.max(1, Math.round(fps * intervalS));
}

/** ~0.04 bits per pixel, capped at 4 Mbps for typical upload links. */
export function cameraBitrate(width: number, height: number, fps: number): number {
  return Math.min(Math.round((width * height * fps * 0.04) / 1000) * 1000, 4_000_000);
}
