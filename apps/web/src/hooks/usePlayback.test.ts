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
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { cmcdPublishTrack } from '@demo-cmcd/cmcd';
import { buildMsfUrl } from '@demo-cmcd/msf';
import type { PlayerOptions } from '@demo-cmcd/media';
import { renderHook } from '@/test/render-hook';
import { fakeSessions } from '@/test/fake-cmcd-session';
import { usePlayback } from './usePlayback';

/** What every fake Player and MSEBuffer did; `catalog` is what the next `initialize` returns. */
const media = vi.hoisted(() => ({
  players: [] as {
    options: PlayerOptions;
    calls: string[];
    failNext: Partial<Record<'initialize' | 'startMedia', Error>>;
  }[],
  buffers: [] as { disposed: boolean }[],
  /** Shared call log of every player, to check ordering across players. */
  log: [] as string[],
  catalog: { payload: new Uint8Array() },
  /** Failures for the player created next. */
  failNext: {} as Partial<Record<'initialize' | 'startMedia', Error>>,
}));

vi.mock('@demo-cmcd/media', async importOriginal => {
  const { CMSFCatalog: Catalog } = await import('moqtail');
  class Player {
    readonly entry: (typeof media.players)[number];
    constructor(options: PlayerOptions) {
      this.entry = { options, calls: [], failNext: media.failNext };
      media.failNext = {};
      media.players.push(this.entry);
      media.log.push(`${media.players.length - 1}:new`);
    }
    #call(name: string) {
      this.entry.calls.push(name);
      media.log.push(`${media.players.indexOf(this.entry)}:${name}`);
      const failure = this.entry.failNext[name as 'initialize' | 'startMedia'];
      if (failure) throw failure;
    }
    get catalogPayload() {
      return media.catalog.payload;
    }
    async initialize() {
      this.#call('initialize');
      return Catalog.from(media.catalog.payload.slice().buffer);
    }
    async attachMedia() {
      this.#call('attachMedia');
    }
    async addMediaTrack(name: string) {
      this.#call(`addMediaTrack:${name}`);
    }
    async startMedia() {
      this.#call('startMedia');
    }
    async dispose() {
      this.#call('dispose');
    }
    bufferLengthsMs() {
      return {};
    }
  }
  class MSEBuffer {
    readonly entry = { disposed: false };
    constructor() {
      media.buffers.push(this.entry);
    }
    dispose() {
      this.entry.disposed = true;
    }
  }
  return {
    ...(await importOriginal<typeof import('@demo-cmcd/media')>()),
    Player,
    MSEBuffer,
  };
});

vi.mock('@demo-cmcd/cmcd', async importOriginal => ({
  ...(await importOriginal<typeof import('@demo-cmcd/cmcd')>()),
  CmcdSession: (await import('@/test/fake-cmcd-session')).FakeCmcdSession,
}));

const NAMESPACE = 'moqtail/testsrc';

const VIDEO_LO = {
  name: 'lo',
  packaging: 'cmaf',
  role: 'video',
  codec: 'avc1.42E01E',
  bitrate: 500_000,
};
const VIDEO_HI = { ...VIDEO_LO, name: 'hi', bitrate: 2_000_000 };
const AUDIO = { name: 'a', packaging: 'cmaf', role: 'audio', codec: 'opus' };

function useCatalog(tracks: object[]) {
  const json = {
    version: '1',
    tracks,
    publishTracks: [cmcdPublishTrack(NAMESPACE, ['lo', 'hi', 'a'])],
  };
  media.catalog.payload = new TextEncoder().encode(JSON.stringify(json));
}

function setup() {
  const videoRef = { current: document.createElement('video') as HTMLVideoElement | null };
  const hook = renderHook(() => usePlayback(videoRef));
  const track = (name: string) => {
    const found = hook.current().tracks.find(t => t.name === name);
    if (!found) throw new Error(`no track ${name}`);
    return found;
  };
  const connect = () => act(() => hook.current().connect());
  const waitForStatus = (status: string) =>
    vi.waitFor(() => expect(hook.current().status).toBe(status));
  return { hook, videoRef, track, connect, waitForStatus };
}

const session = () => {
  expect(fakeSessions).toHaveLength(1);
  return fakeSessions[0]!;
};

describe('usePlayback', () => {
  beforeEach(() => useCatalog([VIDEO_LO, VIDEO_HI, AUDIO]));

  afterEach(() => {
    render(null, document.body);
    media.players.length = 0;
    media.buffers.length = 0;
    media.log.length = 0;
    media.failNext = {};
    fakeSessions.length = 0;
    history.replaceState(null, '', '/');
  });

  it('fills relay and namespace from ?url=', () => {
    history.replaceState(
      null,
      '',
      `/?url=${encodeURIComponent(buildMsfUrl('moqt://r.test', 'a/b'))}`,
    );
    const { hook } = setup();

    expect(hook.current().relayUrl).toBe('moqt://r.test');
    expect(hook.current().namespace).toBe('a/b');
  });

  it('plays the highest-bitrate video and the first audio on connect', async () => {
    const { hook, connect } = setup();
    await connect();

    expect(hook.current().status).toBe('playing');
    expect(hook.current().selectedVideo).toBe('hi');
    expect(hook.current().selectedAudio).toBe('a');
    expect(media.players[0]!.calls).toEqual([
      'initialize',
      'attachMedia',
      'addMediaTrack:hi',
      'addMediaTrack:a',
      'startMedia',
    ]);
    expect(session().reports[0]?.event).toBe('ps');
  });

  it('is ready without playing when the catalog has no video', async () => {
    useCatalog([AUDIO]);
    const { hook, connect } = setup();
    await connect();

    expect(hook.current().status).toBe('ready');
    expect(hook.current().selectedVideo).toBeNull();
    expect(media.players[0]!.calls).not.toContain('startMedia');
  });

  it('reports a failed start to CMCD', async () => {
    media.failNext = { startMedia: new Error('no media') };
    const { hook, connect } = setup();
    await connect();

    expect(hook.current().status).toBe('error');
    expect(hook.current().error).toBe('no media');
    expect(media.players[0]!.calls.at(-1)).toBe('dispose');
    expect(session().reports.slice(-2)).toMatchObject([
      { event: 'e', extra: { ec: [{ value: 'PLAYBACK_START_FAILED' }] } },
      { event: 'ps', sta: 'f' },
    ]);
  });

  it('reports a stream error to CMCD', async () => {
    const { hook, connect } = setup();
    await connect();

    act(() => media.players[0]!.options.onStreamError?.('hi', new Error('bad')));

    expect(hook.current().status).toBe('error');
    expect(hook.current().error).toBe('hi: bad');
    expect(session().reports).toContainEqual(
      expect.objectContaining({ event: 'e', extra: { ec: [{ value: 'MEDIA_APPEND_FAILED' }] } }),
    );
  });

  it('reports a failed track switch to CMCD', async () => {
    const { hook, track, connect, waitForStatus } = setup();
    await connect();

    media.failNext = { startMedia: new Error('switch failed') };
    act(() => hook.current().changeTrack(track('lo'), true));
    await waitForStatus('error');

    expect(hook.current().error).toBe('switch failed');
    expect(session().reports).toContainEqual(
      expect.objectContaining({ event: 'e', extra: { ec: [{ value: 'TRACK_SWITCH_FAILED' }] } }),
    );
  });

  it('switches tracks on a new player and keeps the CMCD session', async () => {
    const { hook, videoRef, track, connect, waitForStatus } = setup();
    await connect();
    videoRef.current!.dispatchEvent(new Event('playing'));

    act(() => hook.current().changeTrack(track('lo'), true));
    await waitForStatus('restarting');
    await waitForStatus('playing');

    expect(hook.current().selectedVideo).toBe('lo');
    expect(media.log.filter(c => c === '0:dispose' || c === '1:new')).toEqual([
      '0:dispose',
      '1:new',
    ]);
    expect(media.buffers[0]!.disposed).toBe(true);
    expect(media.players[1]!.calls).toEqual([
      'initialize',
      'attachMedia',
      'addMediaTrack:lo',
      'addMediaTrack:a',
      'startMedia',
    ]);
    expect(session().stopped).toBe(0);
    expect(session().reports.map(r => r.sta)).toContain('p');
    // Starting again, then the lower bitrate, both while nothing renders.
    expect(session().reports.slice(-2)).toMatchObject([
      { event: 'ps', sta: 's' },
      { event: 'bc', sta: 's' },
    ]);
  });

  it('stops playback when every track is unchecked', async () => {
    const { hook, track, connect, waitForStatus } = setup();
    await connect();

    act(() => hook.current().changeTrack(track('hi'), false));
    await waitForStatus('playing');
    expect(hook.current().selectedVideo).toBeNull();
    expect(media.players[1]!.calls).toContain('addMediaTrack:a');

    act(() => hook.current().changeTrack(track('a'), false));
    await waitForStatus('ready');
    expect(media.players[1]!.calls.at(-1)).toBe('dispose');
  });

  it('starts a new CMCD session on reconnect and ends the old one', async () => {
    const { connect } = setup();
    await connect();
    await connect();

    expect(fakeSessions).toHaveLength(2);
    expect(fakeSessions[0]!.stopped).toBe(1);
    expect(fakeSessions[0]!.reports.at(-1)).toMatchObject({ event: 'ps', sta: 'q' });
    expect(fakeSessions[1]!.stopped).toBe(0);
    expect(media.players[0]!.calls.at(-1)).toBe('dispose');
  });

  it('resets playback and reporting', async () => {
    const { hook, connect } = setup();
    await connect();

    await act(() => hook.current().reset());

    expect(hook.current()).toMatchObject({
      status: 'idle',
      tracks: [],
      selectedVideo: null,
      selectedAudio: null,
      cmcdTargets: null,
    });
    expect(session().stopped).toBe(1);
    expect(media.players[0]!.calls.at(-1)).toBe('dispose');
    expect(media.buffers[0]!.disposed).toBe(true);
  });

  it('does nothing without a video element', async () => {
    const { hook, videoRef, connect } = setup();
    videoRef.current = null;
    await connect();

    expect(media.players).toHaveLength(0);
    expect(hook.current().status).toBe('idle');
  });
});
