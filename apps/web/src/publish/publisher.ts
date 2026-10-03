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

import { cmcdPublishTracks, type CmcdTargets } from '@demo-cmcd/cmcd';
import {
  AudioTrackPipeline,
  CatalogPublisher,
  CMAFAudioMuxer,
  CMAFMuxer,
  PublishSession,
  VideoTrackPipeline,
} from '@demo-cmcd/media';
import { MSF_VERSION, type PublisherCatalog } from '@demo-cmcd/msf';
import { logger } from 'moqtail';
import type { PublishStatus, SourceState } from '../types';
import {
  cameraBitrate,
  CAMERA_ENCODER_CONFIG_BASE,
  CATALOG_INTERVAL_MS,
  keyframeEvery,
  KEYFRAME_INTERVAL_S,
  OPUS_FRAME_US,
  SCREEN_AUDIO_TRACK,
  SCREEN_ENCODER_CONFIG,
  SILENT_AUDIO_CONFIG,
  TEST_AUDIO_TRACK,
  TEST_ENCODER_CONFIG,
  VIDEO_TRACK,
} from './encoding';
import { SILENT_AUDIO_TICK_HZ, SilentAudio } from './silent-audio';
import { startCapture, startPacedCapture, type Capture } from './sources';
import { TestPattern } from './test-pattern';

const CATALOG_PRIORITY = 0;
const MEDIA_PRIORITY = 1;

export interface PublisherConfig {
  relayUrl: string;
  namespace: string[];
  sources: SourceState[];
  /** Ask viewers to report CMCD via a catalog publish track. */
  requestCmcd: boolean;
  /** Where viewers send CMCD: the relay they watch from, a collector, or both. */
  cmcdTargets: CmcdTargets;
  onStatus: (status: PublishStatus, error?: string) => void;
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Publishes the enabled sources (a silent audio track with Test Source and screen share), plus a
 * catalog, under one namespace.
 */
export class Publisher {
  readonly #config: PublisherConfig;
  readonly #pipelines: Array<VideoTrackPipeline | AudioTrackPipeline> = [];
  readonly #captures: Capture[] = [];
  #session: PublishSession | null = null;
  #catalog: CatalogPublisher | null = null;
  #testPattern: TestPattern | null = null;
  #screenAudio: SilentAudio | null = null;
  #stopped = false;
  /**
   * Every track's first group ID: the wall clock in ms when this Go Live began. A later Go Live
   * under the same namespace then starts above every group of this one (MSF-01 §6.1).
   */
  readonly #firstGroup = BigInt(Date.now());

  constructor(config: PublisherConfig) {
    this.#config = config;
  }

  /** The test source's canvas stream, for the local preview. */
  get testStream(): MediaStream | null {
    return this.#testPattern?.stream ?? null;
  }

  async start(): Promise<void> {
    const { relayUrl, sources, onStatus } = this.#config;
    const namespace = this.#config.namespace.join('/');
    try {
      const session = await PublishSession.open(relayUrl, namespace, {
        onClosed: reason => this.#connectionLost(reason),
      });
      this.#session = session;
      const catalog: PublisherCatalog = { version: MSF_VERSION, tracks: [] };
      const catalogPublisher = new CatalogPublisher(
        await session.track('catalog', CATALOG_PRIORITY, { firstGroup: this.#firstGroup }),
        catalog,
      );
      this.#catalog = catalogPublisher;

      for (const source of sources.filter(s => s.enabled)) {
        await this.#startSource(source, session, catalog, catalogPublisher, namespace);
      }
      if (this.#config.requestCmcd) {
        catalog.publishTracks = cmcdPublishTracks(
          namespace,
          catalog.tracks.map(t => t.name),
          this.#config.cmcdTargets,
        );
      }
      catalogPublisher.start(CATALOG_INTERVAL_MS);
      onStatus('publishing');
    } catch (err) {
      logger.error('publisher', `start failed: ${errorMessage(err)}`);
      if (!this.#stopped) {
        onStatus('error', errorMessage(err));
        await this.stop();
      }
    }
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#catalog?.stop();
    this.#testPattern?.stop();
    this.#screenAudio?.stop();
    for (const capture of this.#captures) capture.stop();
    for (const pipeline of this.#pipelines) pipeline.close();
    await this.#session?.close();
  }

  async #startSource(
    source: SourceState,
    session: PublishSession,
    catalog: PublisherCatalog,
    catalogPublisher: CatalogPublisher,
    namespace: string,
  ): Promise<void> {
    const kind = source.kind;
    const trackName = VIDEO_TRACK[kind];
    const config = videoConfig(source);
    catalog.tracks.push({
      name: trackName,
      role: 'video',
      packaging: 'cmaf',
      isLive: true,
      codec: config.codec,
      width: config.width,
      height: config.height,
      bitrate: config.bitrate,
      timescale: CMAFMuxer.TIMESCALE,
    });
    const video = new VideoTrackPipeline({
      channel: await session.track(trackName, MEDIA_PRIORITY, {
        firstGroup: this.#firstGroup,
        startWhen: () => catalogPublisher.published,
      }),
      config,
      onInit: init => catalogPublisher.setInitData(trackName, init),
      onError: e => this.#encoderError(trackName, e),
    });
    this.#pipelines.push(video);
    const every = keyframeEvery(config.framerate, KEYFRAME_INTERVAL_S[kind]);

    if (kind === 'test') {
      const audio = await this.#startSilentAudio(
        TEST_AUDIO_TRACK,
        config.framerate,
        session,
        catalog,
        catalogPublisher,
      );
      this.#testPattern = new TestPattern({
        width: config.width,
        height: config.height,
        fps: config.framerate,
        keyframeEvery: every,
        label: namespace,
        video,
        audio,
        framesPerTick: SILENT_AUDIO_CONFIG.sampleRate / config.framerate,
      });
      this.#testPattern.start();
      return;
    }
    const track = source.stream?.getVideoTracks()[0];
    if (!track) throw new Error(`${kind} source has no video track`);
    if (kind === 'camera') {
      this.#captures.push(
        startCapture({
          pipeline: video,
          track,
          width: config.width,
          height: config.height,
          keyframeEvery: every,
          redraw: source.embedTimestamp,
          embedTimestamp: source.embedTimestamp,
        }),
      );
      return;
    }
    // Screen frames arrive only when the content changes: a clock paces the video, and both
    // timelines start with the first captured frame.
    const audio = await this.#startSilentAudio(
      SCREEN_AUDIO_TRACK,
      SILENT_AUDIO_TICK_HZ,
      session,
      catalog,
      catalogPublisher,
    );
    const silent = audio && new SilentAudio(audio);
    this.#screenAudio = silent;
    this.#captures.push(
      startPacedCapture({
        pipeline: video,
        track,
        width: config.width,
        height: config.height,
        fps: config.framerate,
        keyframeEvery: every,
        embedTimestamp: source.embedTimestamp,
        onFirstFrame: () => silent?.start(),
        onEnded: () => silent?.stop(),
      }),
    );
  }

  /**
   * A silent Opus track (keeps hidden viewers playing), one object per tick of an `fps` clock;
   * null without Opus.
   */
  async #startSilentAudio(
    trackName: string,
    fps: number,
    session: PublishSession,
    catalog: PublisherCatalog,
    catalogPublisher: CatalogPublisher,
  ): Promise<AudioTrackPipeline | null> {
    const packetsPerTick = 1_000_000 / OPUS_FRAME_US / fps;
    if (!Number.isInteger(packetsPerTick)) {
      throw new Error(`${trackName} fps ${fps} does not fit whole 20 ms Opus packets`);
    }
    const cfg = SILENT_AUDIO_CONFIG;
    if (
      typeof AudioEncoder === 'undefined' ||
      !(await AudioEncoder.isConfigSupported(cfg)).supported
    ) {
      logger.warn('publisher', `Opus encoding not supported: ${trackName} not published`);
      return null;
    }
    catalog.tracks.push({
      name: trackName,
      role: 'audio',
      packaging: 'cmaf',
      isLive: true,
      codec: cfg.codec,
      samplerate: cfg.sampleRate,
      channelConfig: String(cfg.numberOfChannels),
      bitrate: cfg.bitrate,
      timescale: CMAFAudioMuxer.TIMESCALE,
    });
    const audio = new AudioTrackPipeline({
      channel: await session.track(trackName, MEDIA_PRIORITY, {
        firstGroup: this.#firstGroup,
        startWhen: () => catalogPublisher.published,
      }),
      config: cfg,
      packetsPerObject: packetsPerTick,
      groupDurationUs: 1_000_000,
      onInit: init => catalogPublisher.setInitData(trackName, init),
      onError: e => this.#encoderError(trackName, e),
    });
    this.#pipelines.push(audio);
    return audio;
  }

  #connectionLost(reason: unknown): void {
    if (this.#stopped) return;
    const message = `relay connection lost: ${errorMessage(reason)}`;
    logger.error('publisher', message);
    this.#config.onStatus('error', message);
    void this.stop();
  }

  #encoderError(track: string, error: DOMException): void {
    if (!this.#stopped) logger.error('publisher', `${track} encoder error: ${error.message}`);
  }
}

/** Encoder settings of a source: capture size and rate for camera and screen. */
function videoConfig(source: SourceState): VideoEncoderConfig & { framerate: number } {
  if (source.kind === 'test') return TEST_ENCODER_CONFIG;
  const settings = source.stream?.getVideoTracks()[0]?.getSettings() ?? {};
  const fps = settings.frameRate ?? 30;
  if (source.kind === 'screen') {
    const width = Math.min(settings.width ?? 1280, 1280);
    const height = Math.min(settings.height ?? 720, 720);
    return { ...SCREEN_ENCODER_CONFIG, width, height, framerate: fps };
  }
  const width = settings.width ?? 1280;
  const height = settings.height ?? 720;
  return {
    ...CAMERA_ENCODER_CONFIG_BASE,
    width,
    height,
    framerate: fps,
    bitrate: cameraBitrate(width, height, fps),
  };
}
