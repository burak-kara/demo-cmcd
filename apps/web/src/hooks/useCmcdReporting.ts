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
import {
  CMCD_EVENT_TYPE,
  CmcdPlayerMetrics,
  CmcdSession,
  cmcdPublishTrack,
  type CmcdRelay,
  type CmcdTargetView,
} from '@demo-cmcd/cmcd';
import { parsePublishTracks, type CMSFPublishTrack } from '@demo-cmcd/msf';
import { DEFAULT_LIVE_EDGE_DELAY } from '@demo-cmcd/media';
import { logger, type CMSFCatalog } from 'moqtail';

export interface CmcdReporting {
  targets: CmcdTargetView[] | null;
  /** Metrics of the current Connect, or null between sessions. */
  metrics(): CmcdPlayerMetrics | null;
  /** Starts collecting metrics for a new Connect on `video`. */
  begin(video: HTMLVideoElement): void;
  /**
   * Starts reporting to the catalog's CMCD targets without waiting for them; does nothing while
   * a session is running. Targets without a `connectionUri` publish on `relay`, the connection
   * that delivered the catalog.
   */
  start(catalog: CMSFCatalog, catalogPayload: Uint8Array | null, relay: CmcdRelay): void;
  stop(): Promise<void>;
}

/** CMCD reporting state: one session per Connect, surviving track switches. */
export function useCmcdReporting(namespace: string): CmcdReporting {
  const metricsRef = useRef<CmcdPlayerMetrics | null>(null);
  const cmcdRef = useRef<CmcdSession | null>(null);
  const [targets, setTargets] = useState<CmcdTargetView[] | null>(null);

  const metrics = useCallback(() => metricsRef.current, []);

  const begin = useCallback(
    (video: HTMLVideoElement) => {
      metricsRef.current = new CmcdPlayerMetrics(video, {
        contentId: namespace,
        targetLatencyMs: DEFAULT_LIVE_EDGE_DELAY * 1000,
      });
    },
    [namespace],
  );

  // Everything before the await runs at once, so callers need not wait for the targets
  // to finish (a dead CMCD endpoint must not hold up the next Connect).
  const stop = useCallback(async () => {
    // quit() emits the final play-state report before the session closes.
    metricsRef.current?.quit();
    const session = cmcdRef.current;
    cmcdRef.current = null;
    metricsRef.current?.dispose();
    metricsRef.current = null;
    setTargets(null);
    await session?.stop();
  }, []);

  useEffect(() => {
    const onPageHide = () => void stop();
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [stop]);

  // Starts reporting without waiting for the CMCD targets: playback never waits on them,
  // and a CMCD failure never fails playback.
  const start = useCallback(
    (catalog: CMSFCatalog, catalogPayload: Uint8Array | null, relay: CmcdRelay) => {
      const playerMetrics = metricsRef.current;
      if (!playerMetrics || cmcdRef.current) return;
      let tracks: CMSFPublishTrack[] = [];
      if (catalogPayload) {
        const found = parsePublishTracks(catalogPayload, CMCD_EVENT_TYPE);
        for (const warning of found.warnings) logger.warn('cmcd', `catalog: ${warning}`);
        tracks = found.tracks;
      }
      if (tracks.length === 0 && new URLSearchParams(window.location.search).get('cmcd') === '1') {
        tracks = [
          cmcdPublishTrack(
            namespace,
            catalog.getTracks().map(t => t.name),
          ),
        ];
      }
      if (tracks.length === 0) return;

      try {
        const session = new CmcdSession({
          tracks,
          catalogNamespace: namespace,
          relay,
          snapshot: () => playerMetrics.snapshot(),
          // A stopped session may still settle its targets; only the current one is shown.
          onUpdate: s => {
            if (cmcdRef.current === s) setTargets(s.targets);
          },
        });
        cmcdRef.current = session;
        setTargets(session.targets);
        playerMetrics.onEvent = (event, extra) => session.report(event, extra);
        session.report('ps');
      } catch (err) {
        logger.error('cmcd', `reporting disabled: ${(err as Error).message}`);
      }
    },
    [namespace],
  );

  return { targets, metrics, begin, start, stop };
}
