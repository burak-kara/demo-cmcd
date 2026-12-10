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

import type { CmcdData, CmcdEvent, CmcdListItem, CmcdPlayState } from './keys'
import type { CmcdPlayerSnapshot } from './reporter'
import { NetworkTelemetry, type CMSFTrack } from 'moqtail'

type Role = 'video' | 'audio'

/** What the player reports after appending a media object to a SourceBuffer. */
export interface AppendedMedia {
  role: Role
  /** End of the SourceBuffer's last buffered range after the append, in seconds. */
  bufferedEnd: number
  /** LOC Timestamp property of the object in ms since the Unix epoch, if present. */
  locTimestampMs?: number
}

export interface CmcdPlayerMetricsOptions {
  contentId: string
  /** Target live latency in milliseconds, reported as `tl`. */
  targetLatencyMs: number
}

const OBJECT_TYPE: Record<Role, 'v' | 'a'> = { video: 'v', audio: 'a' }
const ROLES: Role[] = ['video', 'audio']
const THROUGHPUT_WINDOW_MS = 3000
const MAX_TIMELINE_ENTRIES = 600
/** `HTMLMediaElement.HAVE_FUTURE_DATA`: the next frame is buffered (HTML, Ready states). */
const HAVE_FUTURE_DATA = 3

export interface MetricsSource {
  bufferLengthsMs(): Partial<Record<Role, number>>
}

export interface TrackSelection {
  video?: CMSFTrack
  audio?: CMSFTrack
}

function kbps(bps: number | undefined): number | undefined {
  return bps === undefined ? undefined : Math.round(bps / 1000)
}

/** Drops the keys whose value is undefined, as `exactOptionalPropertyTypes` requires of optional fields. */
function compact<T extends object>(values: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>
  }
}

function perRole(values: Partial<Record<Role, number | undefined>>): CmcdListItem<number>[] | undefined {
  const items: CmcdListItem<number>[] = []
  for (const role of ROLES) {
    const value = values[role]
    if (value !== undefined) items.push({ value, type: OBJECT_TYPE[role] })
  }
  return items.length > 0 ? items : undefined
}

/**
 * Collects the player state that CMCD reports need, from the video element and from
 * {@link Player} hooks, for one playback session. It outlives individual {@link Player}
 * instances, which are recreated on every track switch.
 *
 * Reported play states: `s` starting, `p` playing, `a` paused, `r` rebuffering, `f` fatal
 * error, `q` quit. Seeking (`k`) is not reported: this live player seeks internally for
 * gap jumps and live-edge recovery, which are not user seeks. A `waiting` while the video
 * is seeking is not a rebuffer either: CTA-5004-B `bs`/`bsd` mean the buffer ran dry, and
 * these seeks land in buffered media, so the wait only covers decoding the new position. A
 * seek that completes without the next frame (`readyState` below `HAVE_FUTURE_DATA`) has run
 * the buffer dry: the element fires no further `waiting`, so `seeked` starts the rebuffer.
 * A `waiting` after the seek completed is reported as usual.
 */
export class CmcdPlayerMetrics {
  /** Receives CMCD events triggered by player state changes. */
  onEvent?: ((event: CmcdEvent, extra?: CmcdData) => void) | undefined

  readonly #video: HTMLVideoElement
  readonly #cid: string
  readonly #targetLatencyMs: number
  readonly #sessionStart = performance.now()
  readonly #throughput = new NetworkTelemetry(THROUGHPUT_WINDOW_MS)

  #source: MetricsSource | null = null
  #state: CmcdPlayState = 's'
  #loading = true
  #msd: number | undefined
  #rebufferStart: number | undefined
  #starvations: number[] = []
  #timeline: { end: number; ts: number }[] = []
  #timelineRole: Role | undefined
  #tracks: CMSFTrack[] = []
  #selection: TrackSelection = {}
  #droppedBase = 0
  #muted: boolean
  #expanded = false

  constructor(video: HTMLVideoElement, options: CmcdPlayerMetricsOptions) {
    this.#video = video
    this.#cid = options.contentId
    this.#targetLatencyMs = options.targetLatencyMs
    this.#muted = this.#isMuted()
    video.addEventListener('playing', this.#onPlaying)
    video.addEventListener('pause', this.#onPause)
    video.addEventListener('waiting', this.#onWaiting)
    video.addEventListener('seeked', this.#onSeeked)
    video.addEventListener('error', this.#onMediaError)
    video.addEventListener('volumechange', this.#onVolumeChange)
    document.addEventListener('visibilitychange', this.#onVisibilityChange)
    document.addEventListener('fullscreenchange', this.#onFullscreenChange)
  }

  get state(): CmcdPlayState {
    return this.#state
  }

  /** Points buffer-length sampling at a newly created player. */
  attach(source: MetricsSource | null): void {
    this.#source = source
  }

  /**
   * Marks the start of a (re)load, e.g. a track switch. Nothing renders until `playing`, so
   * the state moves to `s` (starting). Pause and waiting events are ignored until then, so
   * the reload is not reported as a pause or a rebuffer.
   */
  beginLoad(): void {
    // A rebuffer in progress ends here: the reload that follows is not starvation.
    this.#endRebuffer()
    this.#droppedBase += this.#droppedFrames()
    this.#loading = true
    this.#timeline = []
    this.#timelineRole = undefined
    this.#setState('s')
  }

  /** Updates the available and selected tracks; reports `bc` when the selected bitrate changes. */
  setTracks(tracks: CMSFTrack[], selection: TrackSelection): void {
    const before = this.#selectedBitrates()
    this.#tracks = tracks
    this.#selection = selection
    const after = this.#selectedBitrates()
    const hadSelection = before.video !== undefined || before.audio !== undefined
    if (hadSelection && (before.video !== after.video || before.audio !== after.audio)) {
      this.onEvent?.('bc')
    }
  }

  onBytesReceived(bytes: number): void {
    this.#throughput.push({ latency: 0, size: bytes })
  }

  onMediaAppended(info: AppendedMedia): void {
    if (info.locTimestampMs === undefined) return
    // Map media time to publisher wall-clock time using a single role, video preferred.
    if (this.#timelineRole === undefined || (info.role === 'video' && this.#timelineRole === 'audio')) {
      this.#timelineRole = info.role
      this.#timeline = []
    }
    if (info.role !== this.#timelineRole) return
    const last = this.#timeline[this.#timeline.length - 1]
    if (last && info.bufferedEnd < last.end) this.#timeline = []
    this.#timeline.push({ end: info.bufferedEnd, ts: info.locTimestampMs })
    if (this.#timeline.length > MAX_TIMELINE_ENTRIES) this.#timeline.shift()
  }

  /** Reports an application error (`e` event with `ec`); a fatal error also sets state `f`. */
  error(code: string, fatal: boolean): void {
    this.onEvent?.('e', { ec: [{ value: code }] })
    if (fatal) this.#setState('f')
  }

  /** User ended playback before completion. */
  quit(): void {
    this.#setState('q')
  }

  snapshot(): CmcdPlayerSnapshot {
    const now = performance.now()
    const rebuffering = this.#rebufferStart !== undefined
    const current = rebuffering ? now - this.#rebufferStart! : 0
    const bufferLengths = this.#source?.bufferLengthsMs() ?? {}
    const selected = this.#selectedBitrates()
    const top: Partial<Record<Role, number | undefined>> = {}
    const low: Partial<Record<Role, number | undefined>> = {}
    const targetLatency: Partial<Record<Role, number>> = {}
    for (const role of ROLES) {
      if (bufferLengths[role] !== undefined) targetLatency[role] = this.#targetLatencyMs
      const rates = this.#tracks.filter((t) => t.role === role && t.bitrate !== undefined).map((t) => t.bitrate!)
      if (rates.length > 0) {
        top[role] = kbps(Math.max(...rates))
        low[role] = kbps(Math.min(...rates))
      }
    }
    const mtpKbps = Math.round((this.#throughput.throughput * 8) / 1000)
    const playhead = this.#playheadWallClock()
    // Latency compares the publisher's clock with this one (docs/known-limitations.md, Clocks).
    // A negative value means they disagree: the latency is unknown, so it is omitted (CTA-5004-B §3).
    const latency = playhead === undefined ? undefined : Date.now() - playhead

    return {
      bg: document.hidden,
      bsa: [{ value: this.#starvations.length + (rebuffering ? 1 : 0) }],
      bsda: [{ value: this.#starvations.reduce((a, b) => a + b, 0) + current }],
      cid: this.#cid,
      dfa: this.#droppedBase + this.#droppedFrames(),
      // 0 when not playing (CTA-5004-B `pr`).
      pr: this.#state === 'p' ? this.#video.playbackRate : 0,
      st: Number.isFinite(this.#video.duration) ? 'v' : 'll',
      sta: this.#state,
      ...compact({
        bl: perRole(bufferLengths),
        br: perRole(selected),
        lb: perRole(low),
        ltc: latency !== undefined && latency >= 0 ? latency : undefined,
        msd: this.#msd,
        // Below 50 kbps the mandated 100 kbps rounding yields 0, which reads as unknown.
        mtp: mtpKbps >= 50 ? [{ value: mtpKbps }] : undefined,
        // Playhead bitrate only once media has been rendered.
        pb: this.#msd === undefined ? undefined : perRole(selected),
        pt: playhead,
        tb: perRole(top),
        tbl: perRole(targetLatency),
      }),
      rebuffering,
      starvationDurationsMs: [...this.#starvations],
    }
  }

  dispose(): void {
    const video = this.#video
    video.removeEventListener('playing', this.#onPlaying)
    video.removeEventListener('pause', this.#onPause)
    video.removeEventListener('waiting', this.#onWaiting)
    video.removeEventListener('seeked', this.#onSeeked)
    video.removeEventListener('error', this.#onMediaError)
    video.removeEventListener('volumechange', this.#onVolumeChange)
    document.removeEventListener('visibilitychange', this.#onVisibilityChange)
    document.removeEventListener('fullscreenchange', this.#onFullscreenChange)
    this.#expanded = false
    this.onEvent = undefined
  }

  #selectedBitrates(): Partial<Record<Role, number | undefined>> {
    return {
      video: kbps(this.#selection.video?.bitrate),
      audio: kbps(this.#selection.audio?.bitrate),
    }
  }

  #isMuted(): boolean {
    return this.#video.muted || this.#video.volume === 0
  }

  #droppedFrames(): number {
    return this.#video.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0
  }

  /** Publisher wall-clock time (ms) of the frame at the playhead, from LOC timestamps. */
  #playheadWallClock(): number | undefined {
    const current = this.#video.currentTime
    const entry = this.#timeline.find((e) => e.end >= current)
    if (!entry) return undefined
    return Math.round(entry.ts - (entry.end - current) * 1000)
  }

  #setState(state: CmcdPlayState): void {
    if (state === this.#state) return
    // Leaving `r` in any direction (playing, paused, quit, fatal error) ends the rebuffer.
    if (this.#state === 'r') this.#endRebuffer()
    this.#state = state
    this.onEvent?.('ps')
  }

  #endRebuffer(): void {
    if (this.#rebufferStart === undefined) return
    this.#starvations.push(Math.round(performance.now() - this.#rebufferStart))
    this.#rebufferStart = undefined
  }

  #onPlaying = () => {
    this.#loading = false
    if (this.#msd === undefined) this.#msd = Math.round(performance.now() - this.#sessionStart)
    this.#setState('p')
  }

  #onPause = () => {
    if (this.#loading || this.#state === 'f' || this.#state === 'q') return
    this.#setState('a')
  }

  #startRebuffer(): void {
    if (this.#loading || this.#state !== 'p') return
    this.#rebufferStart = performance.now()
    this.#setState('r')
  }

  #onWaiting = () => {
    if (!this.#video.seeking) this.#startRebuffer()
  }

  #onSeeked = () => {
    if (this.#video.readyState < HAVE_FUTURE_DATA) this.#startRebuffer()
  }

  #onMediaError = () => {
    const code = this.#video.error?.code
    this.error(code === undefined ? 'MEDIA_ERR' : `MEDIA_ERR_${code}`, true)
  }

  #onVolumeChange = () => {
    const muted = this.#isMuted()
    if (muted === this.#muted) return
    this.#muted = muted
    this.onEvent?.(muted ? 'm' : 'um')
  }

  #onVisibilityChange = () => {
    this.onEvent?.('b')
  }

  /** `pe` when the video (or an ancestor) enters fullscreen, `pc` when it leaves; other elements are ignored. */
  #onFullscreenChange = () => {
    const expanded = document.fullscreenElement?.contains(this.#video) ?? false
    if (expanded === this.#expanded) return
    this.#expanded = expanded
    this.onEvent?.(expanded ? 'pe' : 'pc')
  }
}
