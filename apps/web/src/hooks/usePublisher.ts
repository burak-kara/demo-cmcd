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

import { useState, useRef, useCallback, useEffect } from 'preact/hooks';
import { uniqueNamesGenerator, colors, animals } from 'unique-names-generator';
import { buildMsfUrl } from '@demo-cmcd/msf';
import { logger } from 'moqtail';
import { Publisher } from '@/publish/publisher';
import type { PublishStatus, SourceKind, SourceState, Tab } from '@/types';
import type { PublisherPanelProps } from '@/components/PublisherPanel';
import { DEFAULT_CMCD_COLLECTOR_URL, DEFAULT_RELAY_URL } from '@/config';

export interface Publishing extends PublisherPanelProps {
  testStream: MediaStream | null;
}

function generateNamespace(): string {
  const slug = uniqueNamesGenerator({
    dictionaries: [colors, animals],
    separator: '-',
    length: 2,
    style: 'lowerCase',
  });
  return `moqtail/${slug}`;
}

/** The watch link: an MSF URL naming the catalog track (MSF-01 §11.1). */
function getWatchUrl(relayUrl: string, namespace: string): string {
  const msfUrl = buildMsfUrl(relayUrl, namespace, 'catalog');
  if (!msfUrl) return '';
  const base = window.location.origin + window.location.pathname;
  return `${base}?url=${encodeURIComponent(msfUrl)}`;
}

/** A URL as typed, compared without case, surrounding blanks or a trailing slash. */
const normalizeUrl = (url: string) => url.trim().toLowerCase().replace(/\/+$/, '');

/** Why the chosen CMCD targets cannot be used, or null when they can. */
function cmcdTargetsError(
  requestCmcd: boolean,
  toRelay: boolean,
  toCollector: boolean,
  collectorUrl: string,
  relayUrl: string,
): string | null {
  if (!requestCmcd) return null;
  if (!toRelay && !toCollector) return 'Choose where viewers report CMCD';
  if (!toCollector) return null;
  if (!collectorUrl.trim()) return 'Enter the collector URL';
  // A connectionUri always gets a new connection (MSF-01 §5.2.36): viewers would open a
  // second session to the relay, and the reports would reach the collector, if at all, by the
  // relay route.
  if (normalizeUrl(collectorUrl) === normalizeUrl(relayUrl)) {
    return 'The collector URL is the relay: choose Relay instead';
  }
  return null;
}

const DEFAULT_SOURCES: SourceState[] = [
  { kind: 'camera', enabled: false, available: false, embedTimestamp: false },
  { kind: 'screen', enabled: false, available: false, embedTimestamp: false },
  { kind: 'test', enabled: false, available: true, embedTimestamp: true },
];

export function usePublisher(tab: Tab): Publishing {
  const [relayUrl, setRelayUrl] = useState(DEFAULT_RELAY_URL);
  const [namespace, setNamespace] = useState(generateNamespace);
  const [sources, setSources] = useState<SourceState[]>(DEFAULT_SOURCES);
  const [publishStatus, setPublishStatus] = useState<PublishStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [requestCmcd, setRequestCmcd] = useState(true);
  const [cmcdToRelay, setCmcdToRelay] = useState(false);
  const [cmcdToCollector, setCmcdToCollector] = useState(true);
  const [cmcdCollectorUrl, setCmcdCollectorUrl] = useState(DEFAULT_CMCD_COLLECTOR_URL);
  const targetsError = cmcdTargetsError(
    requestCmcd,
    cmcdToRelay,
    cmcdToCollector,
    cmcdCollectorUrl,
    relayUrl,
  );
  const publisherRef = useRef<Publisher | null>(null);

  // Check device availability when switching to publish tab
  useEffect(() => {
    if (tab !== 'publish') return;
    const check = async () => {
      const md = navigator.mediaDevices;
      const hasGetDisplay = typeof md?.getDisplayMedia === 'function';

      let hasCamera = false;
      let camReason: string | undefined;

      try {
        const devices = await md.enumerateDevices();
        hasCamera = devices.some(d => d.kind === 'videoinput');
        if (!hasCamera) camReason = 'No camera detected';
      } catch {
        camReason = 'Cannot enumerate devices';
      }

      setSources(prev =>
        prev.map(s => {
          if (s.kind === 'camera')
            return { ...s, available: hasCamera, unavailableReason: camReason };
          if (s.kind === 'screen')
            return {
              ...s,
              available: hasGetDisplay,
              unavailableReason: hasGetDisplay ? undefined : 'Screen capture not supported',
            };
          return s; // test source always available
        }),
      );
    };
    check();
  }, [tab]);

  const onSourceToggle = useCallback(async (kind: SourceKind, enabled: boolean) => {
    if (enabled) {
      try {
        let stream: MediaStream;
        if (kind === 'camera') {
          stream = await navigator.mediaDevices.getUserMedia({
            video: {
              width: { ideal: 1280 },
              height: { ideal: 720 },
              aspectRatio: { ideal: 16 / 9 },
            },
          });
        } else if (kind === 'screen') {
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: false,
          });
        } else {
          // test source — no stream needed
          setSources(prev => prev.map(s => (s.kind === kind ? { ...s, enabled: true } : s)));
          return;
        }

        setSources(prev => prev.map(s => (s.kind === kind ? { ...s, enabled: true, stream } : s)));
      } catch (err) {
        // Permission denied or cancelled — leave unchecked
        logger.warn('app', `source toggle denied for ${kind}: ${(err as Error).message}`);
      }
    } else {
      setSources(prev =>
        prev.map(s => {
          if (s.kind !== kind) return s;
          s.stream?.getTracks().forEach(t => t.stop());
          return { ...s, enabled: false, stream: undefined };
        }),
      );
    }
  }, []);

  const onTimestampToggle = useCallback((kind: SourceKind, embed: boolean) => {
    setSources(prev => prev.map(s => (s.kind === kind ? { ...s, embedTimestamp: embed } : s)));
  }, []);

  const onPublish = useCallback(async () => {
    if (publisherRef.current || targetsError) return;

    setPublishStatus('connecting');
    setError(null);

    const nsParts = namespace.split('/').filter(Boolean);
    const publisher = new Publisher({
      relayUrl,
      namespace: nsParts,
      sources,
      requestCmcd,
      cmcdTargets: {
        relay: cmcdToRelay,
        ...(cmcdToCollector ? { collectorUrl: cmcdCollectorUrl.trim() } : {}),
      },
      onStatus: (s, err) => {
        // A failed publisher has stopped itself: let Go Live start a new one.
        if (s === 'error' && publisherRef.current === publisher) publisherRef.current = null;
        setPublishStatus(s);
        setError(err ?? null);
      },
    });
    publisherRef.current = publisher;
    await publisher.start();
  }, [
    relayUrl,
    namespace,
    sources,
    requestCmcd,
    cmcdToRelay,
    cmcdToCollector,
    cmcdCollectorUrl,
    targetsError,
  ]);

  const onStop = useCallback(async () => {
    await publisherRef.current?.stop();
    publisherRef.current = null;
    setPublishStatus('idle');
    setError(null);
  }, []);

  const onRefreshNamespace = useCallback(() => {
    if (publishStatus === 'publishing' || publishStatus === 'connecting') return;
    setNamespace(generateNamespace());
  }, [publishStatus]);

  const isTestSource = sources.some(s => s.kind === 'test' && s.enabled);
  const testStream =
    isTestSource && publishStatus === 'publishing'
      ? (publisherRef.current?.testStream ?? null)
      : null;

  return {
    relayUrl,
    onRelayUrlChange: setRelayUrl,
    namespace,
    onNamespaceChange: setNamespace,
    onRefreshNamespace,
    sources,
    onSourceToggle,
    onTimestampToggle,
    requestCmcd,
    onRequestCmcdChange: setRequestCmcd,
    cmcdToRelay,
    onCmcdToRelayChange: setCmcdToRelay,
    cmcdToCollector,
    onCmcdToCollectorChange: setCmcdToCollector,
    cmcdCollectorUrl,
    onCmcdCollectorUrlChange: setCmcdCollectorUrl,
    cmcdTargetsError: targetsError,
    publishStatus,
    onPublish,
    onStop,
    error,
    watchUrl: getWatchUrl(relayUrl, namespace),
    testStream,
  };
}
