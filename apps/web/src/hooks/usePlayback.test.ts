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
import type { PlayerOptions, RelayConnection } from '@demo-cmcd/media';
import { renderHook } from '@/test/render-hook';
import { FakeCmcdSession, fakeSessions } from '@/test/fake-cmcd-session';
import { usePlayback } from './usePlayback';

/** A relay connection the test can end; `disconnects` counts its owner's disconnects. */
interface FakeConnection extends RelayConnection {
  disconnects: number;
  close(reason: unknown): void;
}

/** What every fake Player and MSEBuffer did; `catalog` is what the next `initialize` returns. */
const media = vi.hoisted(() => ({
  connections: [] as FakeConnection[],
  /** While set, every `connectRelay` waits for it. */
  holdConnect: null as Promise<void> | null,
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
  /** While set, every `dispose` waits for it (a slow unsubscribe and disconnect). */
  holdDispose: null as Promise<void> | null,
  /** While set, every `attachMedia` waits for it. */
  holdAttach: null as Promise<void> | null,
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
      if (media.holdAttach) await media.holdAttach;
    }
    async addMediaTrack(name: string) {
      this.#call(`addMediaTrack:${name}`);
    }
    async startMedia() {
      this.#call('startMedia');
    }
    async dispose() {
      this.#call('dispose');
      if (media.holdDispose) await media.holdDispose;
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
  async function connectRelay(url: string): Promise<RelayConnection> {
    let close!: (reason: unknown) => void;
    const closed = new Promise<unknown>(resolve => (close = resolve));
    const connection = {
      url,
      closed,
      close,
      disconnects: 0,
      client: {
        disconnect: async () => {
          connection.disconnects++;
        },
      },
    } as unknown as FakeConnection;
    media.connections.push(connection);
    if (media.holdConnect) await media.holdConnect;
    return connection;
  }
  return {
    ...(await importOriginal<typeof import('@demo-cmcd/media')>()),
    Player,
    MSEBuffer,
    connectRelay,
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

/** Holds every player `dispose` until the returned function is called. */
function holdDispose(): () => void {
  let release!: () => void;
  media.holdDispose = new Promise(resolve => (release = resolve));
  return () => {
    media.holdDispose = null;
    release();
  };
}

/** Lets every pending promise chain run to its end. */
const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 0)));

/** Players whose last call is not `dispose`. */
const livePlayers = () => media.players.filter(p => p.calls.at(-1) !== 'dispose');

describe('usePlayback', () => {
  beforeEach(() => useCatalog([VIDEO_LO, VIDEO_HI, AUDIO]));

  afterEach(() => {
    render(null, document.body);
    media.players.length = 0;
    media.buffers.length = 0;
    media.log.length = 0;
    media.failNext = {};
    media.holdDispose = null;
    media.holdAttach = null;
    media.connections.length = 0;
    media.holdConnect = null;
    FakeCmcdSession.holdStop = null;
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
    // One relay session for both players and the Relay target: a switch does not reconnect.
    expect(media.connections).toHaveLength(1);
    expect(media.players.map(p => p.options.client)).toEqual([
      media.connections[0]!.client,
      media.connections[0]!.client,
    ]);
    expect(media.connections[0]!.disconnects).toBe(0);
    expect(session().reports.map(r => r.sta)).toContain('p');
    // Starting again, then the lower bitrate, both while nothing renders.
    expect(session().reports.slice(-2)).toMatchObject([
      { event: 'ps', sta: 's' },
      { event: 'bc', sta: 's' },
    ]);
  });

  it('connects once per Connect and shares the connection with the Relay target', async () => {
    const { hook, connect } = setup();
    await connect();

    expect(media.connections.map(c => c.url)).toEqual([hook.current().relayUrl]);
    expect(media.players[0]!.options.client).toBe(media.connections[0]!.client);
    expect(session().options.relay).toBe(media.connections[0]);
  });

  it('disconnects a replaced connection only once its CMCD session has stopped', async () => {
    const { connect } = setup();
    await connect();
    let stopped!: () => void;
    FakeCmcdSession.holdStop = new Promise(resolve => (stopped = resolve));

    await connect();
    await settle();
    expect(media.connections.map(c => c.disconnects)).toEqual([0, 0]);

    stopped();
    await settle();
    expect(media.connections.map(c => c.disconnects)).toEqual([1, 0]);
  });

  it('disconnects on reset', async () => {
    const { hook, connect } = setup();
    await connect();
    await act(() => hook.current().reset());
    await settle();
    expect(media.connections[0]!.disconnects).toBe(1);
  });

  it('disconnects a connection that opens after its Connect was replaced', async () => {
    const { hook } = setup();
    let opened!: () => void;
    media.holdConnect = new Promise(resolve => (opened = resolve));

    // Outside act: act would wait for the connection.
    const connecting = hook.current().connect();
    await act(() => hook.current().reset());
    media.holdConnect = null;
    opened();
    await connecting;
    await settle();

    expect(media.connections[0]!.disconnects).toBe(1);
    expect(media.players).toHaveLength(0);
  });

  it('fails playback when the relay connection is lost', async () => {
    const { hook, connect } = setup();
    await connect();

    act(() => media.connections[0]!.close(new Error('relay went away')));
    await settle();

    expect(hook.current().status).toBe('error');
    expect(hook.current().error).toBe('relay connection lost: relay went away');
    // Reported as the error the viewer sees, not left as a stall (CTA-5004-B e, sta=f).
    expect(session().reports.slice(-2)).toMatchObject([
      { event: 'e', extra: { ec: [{ value: 'RELAY_CONNECTION_LOST' }] } },
      { event: 'ps', sta: 'f' },
    ]);
  });

  it('ignores the loss of a replaced connection', async () => {
    const { hook, connect } = setup();
    await connect();
    await connect();

    act(() => media.connections[0]!.close(new Error('disconnected')));
    await settle();

    expect(hook.current().status).toBe('playing');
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

  describe('overlapping actions', () => {
    it('stops a track switch when the Watch tab is left', async () => {
      const { hook, track, connect } = setup();
      await connect();
      const release = holdDispose();

      act(() => hook.current().changeTrack(track('lo'), true));
      const reset = act(() => hook.current().reset());
      release();
      await reset;
      await settle();

      expect(hook.current().status).toBe('idle');
      expect(livePlayers()).toHaveLength(0);
      expect(media.players.flatMap(p => p.calls)).not.toContain('addMediaTrack:lo');
      expect(session().stopped).toBe(1);
      expect(session().reports.map(r => r.event)).not.toContain('e');
      expect(session().reports.slice(-2)).toMatchObject([{ sta: 's' }, { sta: 'q' }]);
    });

    it('lets a Connect during a track switch own playback', async () => {
      const { hook, track, connect } = setup();
      await connect();
      const release = holdDispose();

      act(() => hook.current().changeTrack(track('lo'), true));
      const reconnect = connect();
      release();
      await reconnect;
      await settle();

      expect(hook.current().status).toBe('playing');
      expect(hook.current().selectedVideo).toBe('hi');
      expect(livePlayers()).toHaveLength(1);
      expect(livePlayers()[0]!.calls).toContain('addMediaTrack:hi');
      expect(media.players.flatMap(p => p.calls)).not.toContain('addMediaTrack:lo');
      expect(fakeSessions).toHaveLength(2);
      expect(fakeSessions[1]!.reports.map(r => r.event)).not.toContain('e');
    });

    it('ignores stream errors from a replaced player', async () => {
      const { hook, track, connect, waitForStatus } = setup();
      await connect();
      act(() => hook.current().changeTrack(track('lo'), true));
      await waitForStatus('playing');
      await settle();

      act(() => media.players[0]!.options.onStreamError?.('hi', new Error('late')));

      expect(hook.current().status).toBe('playing');
      expect(hook.current().error).toBeNull();
      expect(session().reports.map(r => r.event)).not.toContain('e');
    });

    it('still reports stream errors from the player a switch created', async () => {
      const { hook, track, connect, waitForStatus } = setup();
      await connect();
      act(() => hook.current().changeTrack(track('lo'), true));
      await waitForStatus('playing');

      act(() => media.players[1]!.options.onStreamError?.('lo', new Error('bad')));

      expect(hook.current().status).toBe('error');
      expect(session().reports).toContainEqual(
        expect.objectContaining({ event: 'e', extra: { ec: [{ value: 'MEDIA_APPEND_FAILED' }] } }),
      );
    });

    it('reports a track switch made before Connect started reporting', async () => {
      const { hook, track, connect, waitForStatus } = setup();
      await connect();
      const release = holdDispose();

      const reconnect = connect();
      act(() => hook.current().changeTrack(track('lo'), true));
      release();
      await reconnect;
      await waitForStatus('playing');
      await settle();

      expect(livePlayers()).toHaveLength(1);
      expect(livePlayers()[0]!.calls).toContain('addMediaTrack:lo');
      // The switch replaced the second Connect while it ran, so it plays on that Connect's connection.
      expect(livePlayers()[0]!.options.client).toBe(media.connections[1]!.client);
      expect(fakeSessions).toHaveLength(2);
      expect(fakeSessions[0]!.stopped).toBe(1);
      expect(fakeSessions[1]!.stopped).toBe(0);
      expect(fakeSessions[1]!.reports[0]?.event).toBe('ps');
    });

    it('reports a track switch made while Connect attaches media', async () => {
      const { hook, track, waitForStatus } = setup();
      let attached!: () => void;
      const attaching = new Promise<void>(resolve => (attached = resolve));
      media.holdAttach = attaching;

      // Outside act: act would hold back the renders until connect resolves.
      const connecting = hook.current().connect();
      await vi.waitFor(() => expect(hook.current().tracks).toHaveLength(3));
      media.holdAttach = null;
      act(() => hook.current().changeTrack(track('lo'), true));
      attached();
      await connecting;
      await waitForStatus('playing');
      await settle();

      expect(livePlayers()).toHaveLength(1);
      expect(livePlayers()[0]!.calls).toContain('addMediaTrack:lo');
      expect(media.connections).toHaveLength(1);
      expect(livePlayers()[0]!.options.client).toBe(media.connections[0]!.client);
      expect(session().stopped).toBe(0);
      expect(session().reports[0]?.event).toBe('ps');
    });
  });
});
