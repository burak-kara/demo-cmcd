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
import {
  CatalogSubscription,
  connectRelay,
  MSEBuffer,
  Player,
  type Catalog,
  type RelayConnection,
} from '@demo-cmcd/media';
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

/**
 * The relay session of one Connect: every player of its track switches and the CMCD Relay
 * target use it (MSF-01 §5.2.36). `url` and `namespace` are the Connect's, whatever the fields
 * say later.
 */
interface RelayEpoch {
  url: string;
  namespace: string;
  ready: Promise<RelayConnection>;
  /**
   * The namespace's catalog, subscribed once for the whole session (MSF-01 §5), and again only
   * if the relay ends the subscription.
   */
  catalog: Promise<CatalogSubscription>;
  /** Receives the catalog updates of this Connect. */
  onCatalog: (catalog: Catalog) => void;
}

/** Subscribes to the catalog of `namespace`; `onUpdate` receives its updates. */
function subscribeCatalog(
  connection: RelayConnection,
  namespace: string,
  onUpdate: (catalog: Catalog) => void,
): Promise<CatalogSubscription> {
  const subscribed = CatalogSubscription.open(connection.client, Tuple.fromUtf8Path(namespace));
  // A refused subscription is reported where the Connect or switch awaits it.
  subscribed.then(
    subscription => subscription.onUpdate(onUpdate),
    () => {},
  );
  return subscribed;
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
  const epochRef = useRef<RelayEpoch | null>(null);
  const bufferRef = useRef<MSEBuffer | null>(null);
  // Connect, a track switch and reset each start a new generation; an older one that resumes
  // after an await stops there, so it neither plays nor reports over the newer one.
  const generationRef = useRef(0);
  // What a catalog update does, with this render's selection (set below, once startPlayback
  // exists).
  const catalogUpdateRef = useRef<(catalog: Catalog) => void>(() => {});

  const {
    targets: cmcdTargets,
    metrics,
    begin: beginCmcd,
    start: startCmcd,
    stop: stopCmcd,
  } = useCmcdReporting(namespace);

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

  // Opens the relay session of a new Connect. Set at once, before any await: a track switch
  // that replaces the Connect while it runs plays on this session.
  const openEpoch = useCallback((): RelayEpoch => {
    const ready = connectRelay(relayUrl, {
      onBytesReceived: bytes => {
        if (epochRef.current === epoch) metrics()?.onBytesReceived(bytes);
      },
    });
    const onCatalog = (catalog: Catalog) => {
      if (epochRef.current === epoch) catalogUpdateRef.current(catalog);
    };
    const epoch: RelayEpoch = {
      url: relayUrl,
      namespace,
      ready,
      catalog: ready.then(connection => subscribeCatalog(connection, namespace, onCatalog)),
      onCatalog,
    };
    epochRef.current = epoch;
    epoch.ready.then(
      connection =>
        connection.closed.then(reason => {
          if (epochRef.current !== epoch) return;
          const message = `relay connection lost: ${reason instanceof Error ? reason.message : String(reason)}`;
          logger.error('app', message);
          // Playback cannot recover on this Connect: report the error, not a stall.
          metrics()?.error('RELAY_CONNECTION_LOST', true);
          setError(message);
          setStatus('error');
        }),
      // A failed connect is reported where the Connect awaits it.
      () => {},
    );
    return epoch;
  }, [relayUrl, namespace, metrics]);

  // Hands the session over to be closed once `stopped` settles: the CMCD session sends its last
  // reports and PUBLISH_DONE on it first. Waiting for the player's unsubscribes is not needed.
  const releaseEpoch = useCallback((stopped: Promise<void>) => {
    const epoch = epochRef.current;
    epochRef.current = null;
    if (!epoch) return;
    void (async () => {
      await stopped.catch(() => {});
      // A connect that failed has nothing to close.
      const connection = await epoch.ready.catch(() => null);
      await connection?.close();
    })();
  }, []);

  // Returns null when the video element is gone or `generation` was replaced meanwhile.
  const initializePlaybackSession = useCallback(
    async (generation: number, epoch: RelayEpoch) => {
      const isCurrent = () => generationRef.current === generation;
      if (!videoRef.current) return null;

      logger.log('app', `initializePlaybackSession: relay="${epoch.url}" ns="${epoch.namespace}"`);
      const connection = await epoch.ready;
      if (!isCurrent()) return null;
      // A switch plays from the newest catalog at once; a Connect waits for the first one.
      let subscription = await epoch.catalog;
      if (subscription.ended) {
        // The relay ended it (the publisher stopped, say): its catalog may be stale.
        logger.log('app', 'catalog subscription ended: subscribing again');
        epoch.catalog = subscribeCatalog(connection, epoch.namespace, epoch.onCatalog);
        subscription = await epoch.catalog;
      }
      const catalog = subscription.latest ?? (await subscription.first);
      if (!isCurrent() || !videoRef.current) return null;
      const player = new Player({
        client: connection.client,
        namespace: Tuple.fromUtf8Path(epoch.namespace),
        catalog,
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

      const allTracks = sortTracks(catalog.model.getTracks());
      logger.log(
        'app',
        `initializePlaybackSession: ${allTracks.length} track(s): ${allTracks.map(t => `${t.name}(${t.role})`).join(', ')}`,
      );
      setTracks(allTracks);

      await player.attachMedia(videoRef.current);
      if (!isCurrent()) return null;
      bufferRef.current = new MSEBuffer(videoRef.current);
      logger.log('app', 'initializePlaybackSession: media attached, MSEBuffer created');

      return { player, allTracks, catalog, connection };
    },
    [videoRef, metrics],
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

    releaseEpoch(stopCmcd());
    const epoch = openEpoch();
    await disposePlayer();
    if (!isCurrent()) return;
    beginCmcd(videoRef.current);

    try {
      const session = await initializePlaybackSession(generation, epoch);
      if (!session) return;

      const { player, allTracks, catalog, connection } = session;
      startCmcd(catalog.model, catalog.payload, connection);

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
  }, [
    videoRef,
    disposePlayer,
    initializePlaybackSession,
    metrics,
    beginCmcd,
    startCmcd,
    stopCmcd,
    openEpoch,
    releaseEpoch,
  ]);

  // A switch disposes the player and builds another on the Connect's relay session
  // (README.md, Known limitations): Player has no in-session track change.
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
      const epoch = epochRef.current;
      if (!epoch) return;
      setStatus('restarting');
      metrics()?.beginLoad();
      await disposePlayer();
      if (!isCurrent()) return;
      // A switch that replaced a Connect before it started reporting reports in its place.
      if (!metrics()) beginCmcd(videoRef.current);

      try {
        const session = await initializePlaybackSession(generation, epoch);
        if (!session) return;

        const { player, allTracks, catalog, connection } = session;
        startCmcd(catalog.model, catalog.payload, connection);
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

  // A catalog update refreshes the track list; a selected track that left it stops playing.
  // CMCD keeps the publish tracks of the catalog it started with.
  catalogUpdateRef.current = (catalog: Catalog) => {
    const allTracks = sortTracks(catalog.model.getTracks());
    setTracks(allTracks);
    const listed = (name: string | null) =>
      name !== null && allTracks.some(t => t.name === name) ? name : null;
    const video = listed(selectedVideo);
    const audio = listed(selectedAudio);
    if (video === selectedVideo && audio === selectedAudio) {
      // CMCD's bitrate list (tb, lb) and the selected bitrates follow the catalog.
      metrics()?.setTracks(allTracks, {
        video: allTracks.find(t => t.name === video),
        audio: allTracks.find(t => t.name === audio),
      });
      return;
    }
    logger.warn(
      'app',
      `catalog update: ${[selectedVideo, selectedAudio].filter(n => n && !listed(n)).join(', ')} left the catalog`,
    );
    setSelectedVideo(video);
    setSelectedAudio(audio);
    void startPlayback(video, audio);
  };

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
    releaseEpoch(stopCmcd());
    await disposePlayer();
    if (generationRef.current !== generation) return;
    setStatus('idle');
    setError(null);
    setTracks([]);
    setSelectedVideo(null);
    setSelectedAudio(null);
  }, [disposePlayer, stopCmcd, releaseEpoch]);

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
