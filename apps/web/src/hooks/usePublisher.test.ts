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
import { buildMsfUrl } from '@demo-cmcd/msf';
import type { PublisherConfig } from '@/publish/publisher';
import type { SourceKind } from '@/types';
import { DEFAULT_CMCD_COLLECTOR_URL } from '@/config';
import { renderHook } from '@/test/render-hook';
import { usePublisher } from './usePublisher';

/**
 * Every Publisher the hook creates. `start` reports `outcome`: 'error' is a rejected
 * PUBLISH_NAMESPACE (a failed publisher stops itself).
 */
const publishers = vi.hoisted(() => ({
  created: [] as { config: PublisherConfig; started: number; stopped: number }[],
  outcome: 'error' as 'error' | 'publishing',
  testStream: null as MediaStream | null,
}));

vi.mock('@/publish/publisher', () => ({
  Publisher: class {
    readonly entry: { config: PublisherConfig; started: number; stopped: number };
    constructor(config: PublisherConfig) {
      this.entry = { config, started: 0, stopped: 0 };
      publishers.created.push(this.entry);
    }
    async start() {
      this.entry.started++;
      if (publishers.outcome === 'error') {
        this.entry.config.onStatus('error', 'PUBLISH_NAMESPACE rejected');
      } else {
        this.entry.config.onStatus('publishing');
      }
    }
    async stop() {
      this.entry.stopped++;
    }
    get testStream() {
      return publishers.testStream;
    }
  },
}));

// Deterministic namespaces: moqtail/name-1, moqtail/name-2, …
vi.mock('unique-names-generator', async importOriginal => {
  let n = 0;
  return {
    ...(await importOriginal<typeof import('unique-names-generator')>()),
    uniqueNamesGenerator: () => `name-${++n}`,
  };
});

/** happy-dom has no `navigator.mediaDevices`; each test installs the devices it needs. */
function installMediaDevices(devices: Partial<MediaDevices>) {
  Object.defineProperty(navigator, 'mediaDevices', { value: devices, configurable: true });
}

function fakeStream() {
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

const source = (hook: ReturnType<typeof setup>, kind: SourceKind) =>
  hook.current().sources.find(s => s.kind === kind)!;

function setup(tab: 'publish' | 'watch' = 'publish') {
  return renderHook(() => usePublisher(tab));
}

describe('usePublisher', () => {
  afterEach(() => {
    render(null, document.body);
    publishers.created.length = 0;
    publishers.outcome = 'error';
    publishers.testStream = null;
    Reflect.deleteProperty(navigator, 'mediaDevices');
  });

  it('starts a new publisher on Go Live after a failed start', async () => {
    const hook = setup();
    await act(() => hook.current().onPublish());
    expect(hook.current().publishStatus).toBe('error');
    expect(hook.current().error).toBe('PUBLISH_NAMESPACE rejected');

    await act(() => hook.current().onPublish());
    expect(publishers.created.map(p => p.started)).toEqual([1, 1]);
  });

  describe('device check', () => {
    it('offers camera and screen when the browser has them', async () => {
      installMediaDevices({
        enumerateDevices: async () => [{ kind: 'videoinput' } as MediaDeviceInfo],
        getDisplayMedia: vi.fn(),
      });
      const hook = setup();

      await vi.waitFor(() => expect(source(hook, 'camera').available).toBe(true));
      expect(source(hook, 'screen')).toMatchObject({
        available: true,
        unavailableReason: undefined,
      });
      expect(source(hook, 'test').available).toBe(true);
    });

    it('explains why camera and screen are unavailable', async () => {
      installMediaDevices({ enumerateDevices: async () => [] });
      const hook = setup();

      await vi.waitFor(() =>
        expect(source(hook, 'camera').unavailableReason).toBe('No camera detected'),
      );
      expect(source(hook, 'screen')).toMatchObject({
        available: false,
        unavailableReason: 'Screen capture not supported',
      });
    });

    it('reports a failed device enumeration', async () => {
      installMediaDevices({
        enumerateDevices: () => Promise.reject(new Error('denied')),
      });
      const hook = setup();

      await vi.waitFor(() =>
        expect(source(hook, 'camera').unavailableReason).toBe('Cannot enumerate devices'),
      );
      expect(source(hook, 'camera').available).toBe(false);
    });

    it('skips the check on the Watch tab', () => {
      const enumerateDevices = vi.fn(async () => []);
      installMediaDevices({ enumerateDevices });
      setup('watch');

      expect(enumerateDevices).not.toHaveBeenCalled();
    });
  });

  describe('sources', () => {
    it('enables a granted camera with its stream', async () => {
      const { stream } = fakeStream();
      installMediaDevices({ enumerateDevices: async () => [], getUserMedia: async () => stream });
      const hook = setup();

      await act(() => hook.current().onSourceToggle('camera', true));

      expect(source(hook, 'camera')).toMatchObject({ enabled: true, stream });
    });

    it.each(['camera', 'screen'] as const)('leaves a denied %s unchecked', async kind => {
      const denied = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
      installMediaDevices({
        enumerateDevices: async () => [],
        getUserMedia: denied,
        getDisplayMedia: denied,
      });
      const hook = setup();

      await act(() => hook.current().onSourceToggle(kind, true));

      expect(source(hook, kind).enabled).toBe(false);
    });

    it('stops the stream of a disabled source', async () => {
      const { stream, track } = fakeStream();
      installMediaDevices({
        enumerateDevices: async () => [],
        getDisplayMedia: async () => stream,
      });
      const hook = setup();
      await act(() => hook.current().onSourceToggle('screen', true));

      await act(() => hook.current().onSourceToggle('screen', false));

      expect(track.stop).toHaveBeenCalledOnce();
      expect(source(hook, 'screen')).toMatchObject({ enabled: false, stream: undefined });
    });

    it('enables the test source without a capture prompt', async () => {
      const getUserMedia = vi.fn();
      installMediaDevices({ enumerateDevices: async () => [], getUserMedia });
      const hook = setup();

      await act(() => hook.current().onSourceToggle('test', true));

      expect(source(hook, 'test').enabled).toBe(true);
      expect(getUserMedia).not.toHaveBeenCalled();
    });
  });

  describe('publishing', () => {
    it('starts reporting CMCD to the default collector only', () => {
      expect(setup().current()).toMatchObject({
        requestCmcd: true,
        cmcdToRelay: false,
        cmcdToCollector: true,
        cmcdCollectorUrl: DEFAULT_CMCD_COLLECTOR_URL,
        cmcdTargetsError: null,
      });
    });

    it('reports CMCD to the relay and the collector when both are chosen', async () => {
      const hook = setup();
      act(() => {
        hook.current().onCmcdToRelayChange(true);
        hook.current().onCmcdCollectorUrlChange('moqt://collector.test');
      });
      await act(() => hook.current().onPublish());
      expect(publishers.created[0]!.config.cmcdTargets).toEqual({
        relay: true,
        collectorUrl: 'moqt://collector.test',
      });
    });

    it('sends no collector URL when only the relay is chosen', async () => {
      const hook = setup();
      act(() => {
        hook.current().onCmcdToRelayChange(true);
        hook.current().onCmcdToCollectorChange(false);
        hook.current().onCmcdCollectorUrlChange('');
      });
      expect(hook.current().cmcdTargetsError).toBeNull();
      await act(() => hook.current().onPublish());
      expect(publishers.created[0]!.config.cmcdTargets).toEqual({ relay: true });
    });

    it.each([
      ['no target', false, false, 'moqt://collector.test', 'Choose where viewers report CMCD'],
      ['an empty collector URL', false, true, '  ', 'Enter the collector URL'],
      [
        'the relay as the collector',
        true,
        true,
        ' MOQT://127.0.0.1:4433/ ',
        'The collector URL is the relay: choose Relay instead',
      ],
    ])('does not go live with %s', async (_, toRelay, toCollector, collectorUrl, message) => {
      const hook = setup();
      act(() => {
        hook.current().onRelayUrlChange('moqt://127.0.0.1:4433');
        hook.current().onCmcdToRelayChange(toRelay);
        hook.current().onCmcdToCollectorChange(toCollector);
        hook.current().onCmcdCollectorUrlChange(collectorUrl);
      });
      expect(hook.current().cmcdTargetsError).toBe(message);
      await act(() => hook.current().onPublish());
      expect(publishers.created).toHaveLength(0);
    });

    it('needs no CMCD target when CMCD is not requested', () => {
      const hook = setup();
      act(() => {
        hook.current().onRequestCmcdChange(false);
        hook.current().onCmcdToCollectorChange(false);
      });
      expect(hook.current().cmcdTargetsError).toBeNull();
    });

    it('builds the publisher from the form', async () => {
      const hook = setup();
      act(() => {
        hook.current().onNamespaceChange('moqtail/x-y');
        hook.current().onRequestCmcdChange(false);
        hook.current().onCmcdCollectorUrlChange('moqt://collector.test');
      });
      await act(() => hook.current().onSourceToggle('test', true));

      await act(() => hook.current().onPublish());

      expect(publishers.created).toHaveLength(1);
      const { config } = publishers.created[0]!;
      expect(config).toMatchObject({
        namespace: ['moqtail', 'x-y'],
        requestCmcd: false,
        cmcdTargets: { relay: false, collectorUrl: 'moqt://collector.test' },
      });
      expect(config.sources.find(s => s.kind === 'test')?.enabled).toBe(true);
    });

    it('runs one publisher at a time and starts a new one after Stop', async () => {
      publishers.outcome = 'publishing';
      const hook = setup();
      await act(() => hook.current().onPublish());
      await act(() => hook.current().onPublish());
      expect(publishers.created).toHaveLength(1);
      expect(hook.current().publishStatus).toBe('publishing');

      await act(() => hook.current().onStop());
      expect(publishers.created[0]!.stopped).toBe(1);
      expect(hook.current().publishStatus).toBe('idle');

      await act(() => hook.current().onPublish());
      expect(publishers.created).toHaveLength(2);
    });

    it('keeps the namespace while publishing', async () => {
      publishers.outcome = 'publishing';
      const hook = setup();
      const first = hook.current().namespace;
      act(() => hook.current().onRefreshNamespace());
      const second = hook.current().namespace;
      expect(second).not.toBe(first);

      await act(() => hook.current().onPublish());
      act(() => hook.current().onRefreshNamespace());
      expect(hook.current().namespace).toBe(second);
    });

    it('links the Watch tab to the published namespace', () => {
      const hook = setup();
      act(() => {
        hook.current().onRelayUrlChange('moqt://relay.test');
        hook.current().onNamespaceChange('moqtail/x-y');
      });

      const msfUrl = buildMsfUrl('moqt://relay.test', 'moqtail/x-y', 'catalog');
      expect(msfUrl).toBe('moqt://relay.test#msf:moqtail-x.2dy--catalog');
      expect(hook.current().watchUrl).toBe(
        `${location.origin}${location.pathname}?url=${encodeURIComponent(msfUrl)}`,
      );

      act(() => hook.current().onRelayUrlChange('not a url'));
      expect(hook.current().watchUrl).toBe('');
    });

    it('shows the test stream only while publishing the test source', async () => {
      publishers.outcome = 'publishing';
      publishers.testStream = fakeStream().stream;
      const hook = setup();

      await act(() => hook.current().onPublish());
      expect(hook.current().testStream).toBeNull();

      await act(() => hook.current().onStop());
      await act(() => hook.current().onSourceToggle('test', true));
      expect(hook.current().testStream).toBeNull();

      await act(() => hook.current().onPublish());
      expect(hook.current().testStream).toBe(publishers.testStream);
    });
  });
});
