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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { CMSFCatalog } from 'moqtail';
import { cmcdPublishTrack, type CmcdPublisher, type CmcdRelay } from '@demo-cmcd/cmcd';
import type { CMSFPublishTrack } from '@demo-cmcd/msf';
import { renderHook } from '@/test/render-hook';
import { FakeCmcdSession, fakeSessions } from '@/test/fake-cmcd-session';
import { useCmcdReporting } from './useCmcdReporting';

vi.mock('@demo-cmcd/cmcd', async importOriginal => ({
  ...(await importOriginal<typeof import('@demo-cmcd/cmcd')>()),
  CmcdSession: (await import('@/test/fake-cmcd-session')).FakeCmcdSession,
}));

const NAMESPACE = 'moqtail/testsrc';
/** The connection that delivered the catalog, as usePlayback hands it over. */
const RELAY: CmcdRelay = {
  url: 'moqt://relay.test',
  client: {} as CmcdPublisher,
  closed: new Promise(() => {}),
};
const CMCD_TRACK = cmcdPublishTrack(NAMESPACE, ['video']);

function catalogPayload(publishTracks?: CMSFPublishTrack[]): Uint8Array {
  const json = {
    version: '1',
    tracks: [{ name: 'video', packaging: 'cmaf', role: 'video', codec: 'avc1.42E01E' }],
    ...(publishTracks ? { publishTracks } : {}),
  };
  return new TextEncoder().encode(JSON.stringify(json));
}

const catalogOf = (payload: Uint8Array) => CMSFCatalog.from(payload.slice().buffer);

function setup() {
  const hook = renderHook(() => useCmcdReporting(NAMESPACE));
  const video = document.createElement('video');
  /** begin + start with a catalog that lists `CMCD_TRACK`; returns the new session. */
  const connect = (): FakeCmcdSession => {
    const payload = catalogPayload([CMCD_TRACK]);
    act(() => {
      hook.current().begin(video);
      hook.current().start(catalogOf(payload), payload, RELAY);
    });
    return fakeSessions[fakeSessions.length - 1]!;
  };
  return { hook, video, connect };
}

describe('useCmcdReporting', () => {
  afterEach(() => {
    render(null, document.body);
    fakeSessions.length = 0;
    FakeCmcdSession.failNext = null;
    history.replaceState(null, '', '/');
  });

  it("reports to the catalog's CMCD track", () => {
    const { hook, connect } = setup();
    const session = connect();

    expect(fakeSessions).toHaveLength(1);
    expect(session.options.tracks).toEqual([CMCD_TRACK]);
    expect(session.options.relay).toBe(RELAY);
    expect(session.options.catalogNamespace).toBe(NAMESPACE);
    expect(hook.current().targets).toEqual(session.targets);
    expect(session.reports[0]?.event).toBe('ps');
  });

  it('does not report without a CMCD track or ?cmcd=1', () => {
    const { hook, video } = setup();
    const payload = catalogPayload();
    act(() => {
      hook.current().begin(video);
      hook.current().start(catalogOf(payload), payload, RELAY);
      hook.current().start(catalogOf(payload), null, RELAY);
    });

    expect(fakeSessions).toHaveLength(0);
    expect(hook.current().targets).toBeNull();
  });

  it('falls back to the default CMCD track with ?cmcd=1', () => {
    history.replaceState(null, '', '/?cmcd=1');
    const { hook, video } = setup();
    const payload = catalogPayload();
    act(() => {
      hook.current().begin(video);
      hook.current().start(catalogOf(payload), payload, RELAY);
    });

    expect(fakeSessions).toHaveLength(1);
    expect(fakeSessions[0]!.options.tracks).toEqual([CMCD_TRACK]);
  });

  it('reports the quit before stopping the session', async () => {
    const { hook, connect } = setup();
    const session = connect();

    await act(() => hook.current().stop());

    expect(session.reports.at(-1)).toMatchObject({ event: 'ps', sta: 'q', stoppedBefore: 0 });
    expect(session.stopped).toBe(1);
    expect(hook.current().targets).toBeNull();
    expect(hook.current().metrics()).toBeNull();
  });

  it('ignores updates from a stopped session', async () => {
    const { hook, connect } = setup();
    const first = connect();
    await act(() => hook.current().stop());
    const second = connect();

    act(() => first.settle());
    expect(hook.current().targets).toEqual(second.targets);
    expect(hook.current().targets?.[0]?.publishing).toBe(false);

    act(() => second.settle());
    expect(hook.current().targets?.[0]?.publishing).toBe(true);
  });

  it('stops reporting on pagehide', () => {
    const { connect } = setup();
    const session = connect();

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });

    expect(session.stopped).toBe(1);
    expect(session.reports.at(-1)).toMatchObject({ event: 'ps', sta: 'q', stoppedBefore: 0 });
  });

  it('forwards player metric events to the session', () => {
    const { hook, connect } = setup();
    const session = connect();

    hook.current().metrics()!.error('X', true);

    expect(session.reports.slice(-2)).toMatchObject([
      { event: 'e', extra: { ec: [{ value: 'X' }] } },
      { event: 'ps', sta: 'f' },
    ]);
  });

  it('keeps playback going when the session cannot be created', () => {
    FakeCmcdSession.failNext = new Error('bad CMCD track');
    const { hook, connect } = setup();

    expect(() => connect()).not.toThrow();
    expect(fakeSessions).toHaveLength(0);
    expect(hook.current().targets).toBeNull();
  });

  it('does not report before begin', () => {
    const { hook } = setup();
    const payload = catalogPayload([CMCD_TRACK]);
    act(() => hook.current().start(catalogOf(payload), payload, RELAY));

    expect(fakeSessions).toHaveLength(0);
  });
});
