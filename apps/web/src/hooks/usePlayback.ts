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
  // Connect, a track switch and reset each start a new generation; an older one that resumes
  // after an await stops there, so it neither plays nor reports over the newer one.
  const generationRef = useRef(0);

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

  // Takes the player and buffer before awaiting, so a player created meanwhile is kept.
  const disposePlayer = useCallback(async () => {
    const player = playerRef.current;
    const buffer = bufferRef.current;
    playerRef.current = null;
    bufferRef.current = null;
    if (player) {
      try {
        await player.dispose();
      } catch (err) {
        logger.debug('app', `player dispose failed: ${(err as Error).message}`);
      }
    }
    if (buffer) {
      try {
        buffer.dispose();
      } catch (err) {
        logger.debug('app', `buffer dispose failed: ${(err as Error).message}`);
      }
    }
  }, []);

  // Returns null when the video element is gone or `generation` was replaced meanwhile.
  const initializePlaybackSession = useCallback(
    async (generation: number) => {
      const isCurrent = () => generationRef.current === generation;
      if (!videoRef.current) return null;

      logger.log('app', `initializePlaybackSession: relay="${relayUrl}" ns="${namespace}"`);
      const player = new Player({
        relayUrl,
        namespace: Tuple.fromUtf8Path(namespace),
        receiveCatalogViaSubscribe: true,
        onBytesReceived: bytes => {
          if (isCurrent()) metrics()?.onBytesReceived(bytes);
        },
        onMediaAppended: info => {
          if (isCurrent()) metrics()?.onMediaAppended(info);
        },
        onStreamError: (track, err) => {
          if (!isCurrent()) return;
          metrics()?.error('MEDIA_APPEND_FAILED', true);
          setError(`${track}: ${err instanceof Error ? err.message : String(err)}`);
          setStatus('error');
        },
      });
      playerRef.current = player;
      metrics()?.attach(player);

      const catalog = await player.initialize();
      if (!isCurrent()) return null;
      const allTracks = sortTracks(catalog.getTracks());
      logger.log(
        'app',
        `initializePlaybackSession: ${allTracks.length} track(s): ${allTracks.map(t => `${t.name}(${t.role})`).join(', ')}`,
      );
      setTracks(allTracks);

      await player.attachMedia(videoRef.current);
      if (!isCurrent()) return null;
      bufferRef.current = new MSEBuffer(videoRef.current);
      logger.log('app', 'initializePlaybackSession: media attached, MSEBuffer created');

      return { player, allTracks, catalog };
    },
    [videoRef, relayUrl, namespace, metrics],
  );

  const connect = useCallback(async () => {
    if (!videoRef.current) return;
    const generation = ++generationRef.current;
    const isCurrent = () => generationRef.current === generation;
    setStatus('connecting');
    setError(null);
    setTracks([]);
    setSelectedVideo(null);
    setSelectedAudio(null);

    void stopCmcd();
    await disposePlayer();
    if (!isCurrent()) return;
    beginCmcd(videoRef.current);

    try {
      const session = await initializePlaybackSession(generation);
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
        if (!isCurrent()) return;
        logger.log('app', 'connect: addMediaTrack done, calling startMedia');
        await player.startMedia();
        if (!isCurrent()) return;
        logger.log('app', 'connect: startMedia done — status=playing');
        setStatus('playing');
      } else {
        logger.warn('app', 'connect: no video track found in catalog');
        setStatus('ready');
      }
    } catch (err) {
      // A replaced connect fails because its player was disposed: not a playback failure.
      if (!isCurrent()) return;
      logger.error('app', `connect: error — ${(err as Error).message}`);
      metrics()?.error('PLAYBACK_START_FAILED', true);
      setError((err as Error).message);
      setStatus('error');
      await disposePlayer();
    }
  }, [videoRef, disposePlayer, initializePlaybackSession, metrics, beginCmcd, startCmcd, stopCmcd]);

  // A switch disposes the player and reconnects (README.md, Known limitations): Player has
  // no in-session track change.
  const startPlayback = useCallback(
    async (videoTrack: string | null, audioTrack: string | null) => {
      if (!videoRef.current) return;
      const generation = ++generationRef.current;
      const isCurrent = () => generationRef.current === generation;
      if (!videoTrack && !audioTrack) {
        await disposePlayer();
        if (isCurrent()) setStatus('ready');
        return;
      }

      logger.log(
        'app',
        `startPlayback: video="${videoTrack ?? 'none'}" audio="${audioTrack ?? 'none'}"`,
      );
      setStatus('restarting');
      metrics()?.beginLoad();
      await disposePlayer();
      if (!isCurrent()) return;
      // A switch that replaced a Connect before it started reporting reports in its place.
      if (!metrics()) beginCmcd(videoRef.current);

      try {
        const session = await initializePlaybackSession(generation);
        if (!session) return;

        const { player, allTracks, catalog } = session;
        startCmcd(catalog, player.catalogPayload);
        metrics()?.setTracks(allTracks, {
          video: allTracks.find(t => t.name === videoTrack),
          audio: allTracks.find(t => t.name === audioTrack),
        });

        if (videoTrack) await player.addMediaTrack(videoTrack);
        if (audioTrack) await player.addMediaTrack(audioTrack);
        if (!isCurrent()) return;

        logger.log('app', 'startPlayback: calling startMedia');
        await player.startMedia();
        if (!isCurrent()) return;
        logger.log('app', 'startPlayback: startMedia done — status=playing');
        setStatus('playing');
      } catch (err) {
        // A replaced switch fails because its player was disposed: not a playback failure.
        if (!isCurrent()) return;
        logger.error('app', `startPlayback: error — ${(err as Error).message}`);
        metrics()?.error('TRACK_SWITCH_FAILED', true);
        setError((err as Error).message);
        setStatus('error');
        await disposePlayer();
      }
    },
    [videoRef, disposePlayer, initializePlaybackSession, metrics, beginCmcd, startCmcd],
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
    const generation = ++generationRef.current;
    void stopCmcd();
    await disposePlayer();
    if (generationRef.current !== generation) return;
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
