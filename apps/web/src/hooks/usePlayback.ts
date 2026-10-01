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
import type { RefObject } from 'preact';
import type { CmcdTargetView } from '@demo-cmcd/cmcd';
import { parseMsfUrl } from '@demo-cmcd/msf';
import { MSEBuffer, Player } from '@demo-cmcd/media';
import { logger, Tuple, type CMSFTrack } from 'moqtail';
import type { Status, Track } from '@/types';
import { DEFAULT_RELAY_URL } from '@/config';
import { useCmcdReporting } from './useCmcdReporting';

export interface Playback {
  relayUrl: string;
  setRelayUrl(url: string): void;
  namespace: string;
  setNamespace(ns: string): void;
  status: Status;
  error: string | null;
  tracks: Track[];
  selectedVideo: string | null;
  selectedAudio: string | null;
  cmcdTargets: CmcdTargetView[] | null;
  connect(): Promise<void>;
  changeTrack(track: Track, checked: boolean): void;
  /** Stops playback and reporting (leaving the Watch tab). */
  reset(): Promise<void>;
}

function sortTracks(tracks: CMSFTrack[]) {
  return [...tracks].sort((a, b) => {
    // sort by bitrate (desc), then resolution (desc), then name (asc)
    const bitrateA = a.bitrate || 0;
    const bitrateB = b.bitrate || 0;
    if (bitrateA !== bitrateB) return bitrateB - bitrateA;

    const resA = (a.width || 0) * (a.height || 0);
    const resB = (b.width || 0) * (b.height || 0);
    if (resA !== resB) return resB - resA;

    return a.name.localeCompare(b.name);
  });
}

export function usePlayback(videoRef: RefObject<HTMLVideoElement | null>): Playback {
  const [relayUrl, setRelayUrl] = useState(DEFAULT_RELAY_URL);
  const [namespace, setNamespace] = useState('moqtail/testsrc');
  const [status, setStatus] = useState<Status>('idle');
  const [tracks, setTracks] = useState<Track[]>([]);
  const [selectedVideo, setSelectedVideo] = useState<string | null>(null);
  const [selectedAudio, setSelectedAudio] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const playerRef = useRef<Player | null>(null);
  const bufferRef = useRef<MSEBuffer | null>(null);

  const {
    targets: cmcdTargets,
    metrics,
    begin: beginCmcd,
    start: startCmcd,
    stop: stopCmcd,
  } = useCmcdReporting(relayUrl, namespace);

  // Pre-populate watch fields from a ?url=moqt://... query param.
  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get('url');
    if (!raw) return;
    const parts = parseMsfUrl(raw);
    if (!parts) return;
    setRelayUrl(parts.relayUrl);
    setNamespace(parts.namespace);
  }, []);

  const disposePlayer = useCallback(async () => {
    if (playerRef.current) {
      try {
        await playerRef.current.dispose();
      } catch (err) {
        logger.debug('app', `player dispose failed: ${(err as Error).message}`);
      }
      playerRef.current = null;
    }
    if (bufferRef.current) {
      try {
        bufferRef.current.dispose();
      } catch (err) {
        logger.debug('app', `buffer dispose failed: ${(err as Error).message}`);
      }
      bufferRef.current = null;
    }
  }, []);

  const initializePlaybackSession = useCallback(async () => {
    if (!videoRef.current) return null;

    logger.log('app', `initializePlaybackSession: relay="${relayUrl}" ns="${namespace}"`);
    const player = new Player({
      relayUrl,
      namespace: Tuple.fromUtf8Path(namespace),
      receiveCatalogViaSubscribe: true,
      onBytesReceived: bytes => metrics()?.onBytesReceived(bytes),
      onMediaAppended: info => metrics()?.onMediaAppended(info),
      onStreamError: (track, err) => {
        metrics()?.error('MEDIA_APPEND_FAILED', true);
        setError(`${track}: ${err instanceof Error ? err.message : String(err)}`);
        setStatus('error');
      },
    });
    playerRef.current = player;
    metrics()?.attach(player);

    const catalog = await player.initialize();
    const allTracks = sortTracks(catalog.getTracks());
    logger.log(
      'app',
      `initializePlaybackSession: ${allTracks.length} track(s): ${allTracks.map(t => `${t.name}(${t.role})`).join(', ')}`,
    );
    setTracks(allTracks);

    await player.attachMedia(videoRef.current);
    bufferRef.current = new MSEBuffer(videoRef.current);
    logger.log('app', 'initializePlaybackSession: media attached, MSEBuffer created');

    return { player, allTracks, catalog };
  }, [videoRef, relayUrl, namespace, metrics]);

  const connect = useCallback(async () => {
    if (!videoRef.current) return;
    setStatus('connecting');
    setError(null);
    setTracks([]);
    setSelectedVideo(null);
    setSelectedAudio(null);

    void stopCmcd();
    await disposePlayer();
    beginCmcd(videoRef.current);

    try {
      const session = await initializePlaybackSession();
      if (!session) return;

      const { player, allTracks, catalog } = session;
      startCmcd(catalog, player.catalogPayload);

      const firstVideo = allTracks.find(t => t.role === 'video');
      const firstAudio = allTracks.find(t => t.role === 'audio');
      logger.log(
        'app',
        `connect: firstVideo="${firstVideo?.name ?? 'none'}" firstAudio="${firstAudio?.name ?? 'none'}"`,
      );
      if (firstVideo) {
        metrics()?.setTracks(allTracks, { video: firstVideo, audio: firstAudio });
        setSelectedVideo(firstVideo.name);
        setSelectedAudio(firstAudio?.name ?? null);
        setStatus('restarting');
        await player.addMediaTrack(firstVideo.name);
        if (firstAudio) await player.addMediaTrack(firstAudio.name);
        logger.log('app', 'connect: addMediaTrack done, calling startMedia');
        await player.startMedia();
        logger.log('app', 'connect: startMedia done — status=playing');
        setStatus('playing');
      } else {
        logger.warn('app', 'connect: no video track found in catalog');
        setStatus('ready');
      }
    } catch (err) {
      logger.error('app', `connect: error — ${(err as Error).message}`);
      metrics()?.error('PLAYBACK_START_FAILED', true);
      setError((err as Error).message);
      setStatus('error');
      await disposePlayer();
    }
  }, [videoRef, disposePlayer, initializePlaybackSession, metrics, beginCmcd, startCmcd, stopCmcd]);

  // A switch disposes the player and reconnects (docs/README.md, Known limitations): Player has
  // no in-session track change.
  const startPlayback = useCallback(
    async (videoTrack: string | null, audioTrack: string | null) => {
      if (!videoRef.current) return;
      if (!videoTrack && !audioTrack) {
        await disposePlayer();
        setStatus('ready');
        return;
      }

      logger.log(
        'app',
        `startPlayback: video="${videoTrack ?? 'none'}" audio="${audioTrack ?? 'none'}"`,
      );
      setStatus('restarting');
      metrics()?.beginLoad();
      await disposePlayer();

      try {
        const session = await initializePlaybackSession();
        if (!session) return;

        const { player, allTracks } = session;
        metrics()?.setTracks(allTracks, {
          video: allTracks.find(t => t.name === videoTrack),
          audio: allTracks.find(t => t.name === audioTrack),
        });

        if (videoTrack) await player.addMediaTrack(videoTrack);
        if (audioTrack) await player.addMediaTrack(audioTrack);

        logger.log('app', 'startPlayback: calling startMedia');
        await player.startMedia();
        logger.log('app', 'startPlayback: startMedia done — status=playing');
        setStatus('playing');
      } catch (err) {
        logger.error('app', `startPlayback: error — ${(err as Error).message}`);
        metrics()?.error('TRACK_SWITCH_FAILED', true);
        setError((err as Error).message);
        setStatus('error');
        await disposePlayer();
      }
    },
    [videoRef, disposePlayer, initializePlaybackSession, metrics],
  );

  const changeTrack = useCallback(
    (track: Track, checked: boolean) => {
      if (track.role !== 'video' && track.role !== 'audio') return;

      let newVideo = selectedVideo;
      let newAudio = selectedAudio;

      if (track.role === 'video') {
        newVideo = track.name === selectedVideo && !checked ? null : track.name;
      } else {
        newAudio = track.name === selectedAudio && !checked ? null : track.name;
      }

      setSelectedVideo(newVideo);
      setSelectedAudio(newAudio);
      startPlayback(newVideo, newAudio);
    },
    [selectedVideo, selectedAudio, startPlayback],
  );

  const reset = useCallback(async () => {
    void stopCmcd();
    await disposePlayer();
    setStatus('idle');
    setError(null);
    setTracks([]);
    setSelectedVideo(null);
    setSelectedAudio(null);
  }, [disposePlayer, stopCmcd]);

  return {
    relayUrl,
    setRelayUrl,
    namespace,
    setNamespace,
    status,
    error,
    tracks,
    selectedVideo,
    selectedAudio,
    cmcdTargets,
    connect,
    changeTrack,
    reset,
  };
}
