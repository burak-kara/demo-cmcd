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

import { logger } from 'moqtail'

// MSE Buffer Configuration
export const DEFAULT_LIVE_EDGE_DELAY = 0.6 // seconds
export const DEFAULT_LIVE_EDGE_TOLERANCE = 0.1 // seconds
export const DEFAULT_BUFFER_CHECK_INTERVAL = 250 // milliseconds
export const DEFAULT_STALL_THRESHOLD = 0.5 // seconds
export const DEFAULT_CATCHUP_PLAYBACK_RATE = 1.05 // 5% faster

export interface MSEBufferConfig {
  /** Delay from live edge in seconds (default: 0.6) */
  liveEdgeDelay: number
  /** Tolerance for live edge in seconds (default: 0.1) */
  liveEdgeTolerance: number
  /** Interval for checking buffered regions in milliseconds (default: 250) */
  bufferCheckInterval: number
  /** Threshold for detecting stalls in seconds (default: 0.5) */
  stallThreshold: number
  /** Playback rate for catching up to live edge (default: 1.05 = 5% faster) */
  catchupPlaybackRate: number
}

/** The part of `TimeRanges` {@link gapSeek} reads; tests supply a fake. */
export interface RangesLike {
  readonly length: number
  start(i: number): number
  end(i: number): number
}

export interface GapSeekOptions {
  /** Distance to the end of the current range, in seconds, under which a gap is jumped. */
  stallThreshold: number
  /** Distance kept behind the end of the last range when rejoining a live stream, in seconds. */
  liveEdgeDelay: number
  /** Whether the stream is live (infinite duration). */
  live: boolean
}

export type SeekDecision = { seek: true; targetTime: number } | { seek: false }

/**
 * Decides whether the playhead must seek to keep playing. Inside a range and within
 * `stallThreshold` of its end, it jumps the gap to the start of the next range, if one exists.
 * Outside every range, a live stream rejoins `liveEdgeDelay` behind the end of the last range
 * (never before its start); VOD seeks to the nearest range boundary.
 */
export function gapSeek(currentTime: number, ranges: RangesLike, options: GapSeekOptions): SeekDecision {
  if (ranges.length === 0) return { seek: false }

  for (let i = 0; i < ranges.length; i++) {
    if (currentTime < ranges.start(i) || currentTime > ranges.end(i)) continue
    if (ranges.end(i) - currentTime > options.stallThreshold) return { seek: false }
    if (i + 1 < ranges.length) return { seek: true, targetTime: ranges.start(i + 1) }
    return { seek: false }
  }

  if (options.live) {
    const last = ranges.length - 1
    return { seek: true, targetTime: Math.max(ranges.start(last), ranges.end(last) - options.liveEdgeDelay) }
  }

  let targetTime = ranges.start(0)
  for (let i = 0; i < ranges.length; i++) {
    for (const boundary of [ranges.start(i), ranges.end(i)]) {
      if (Math.abs(currentTime - boundary) < Math.abs(currentTime - targetTime)) targetTime = boundary
    }
  }
  return { seek: true, targetTime }
}

/**
 * Keeps a live MSE playback near its live edge: jumps gaps between buffered ranges, adjusts the
 * playback rate to hold `liveEdgeDelay` behind the buffer end, and rejoins the live edge when the
 * tab becomes visible again.
 */
export class MSEBuffer {
  readonly #video: HTMLVideoElement
  readonly #config: MSEBufferConfig
  #bufferCheckInterval: ReturnType<typeof setInterval> | undefined
  #disposed = false
  #catchingUp = false
  #catchingDown = false
  #originalPlaybackRate = 1.0

  constructor(video: HTMLVideoElement, config: Partial<MSEBufferConfig> = {}) {
    this.#video = video
    this.#config = {
      liveEdgeDelay: DEFAULT_LIVE_EDGE_DELAY,
      liveEdgeTolerance: DEFAULT_LIVE_EDGE_TOLERANCE,
      bufferCheckInterval: DEFAULT_BUFFER_CHECK_INTERVAL,
      stallThreshold: DEFAULT_STALL_THRESHOLD,
      catchupPlaybackRate: DEFAULT_CATCHUP_PLAYBACK_RATE,
      ...config,
    }

    this.#video.addEventListener('pause', this.#handlePause)
    this.#video.addEventListener('play', this.#handlePlay)
    this.#video.addEventListener('waiting', this.#handleWaiting)
    this.#video.addEventListener('stalled', this.#handleStalled)
    document.addEventListener('visibilitychange', this.#handleTabChange)

    this.#startBufferMonitoring()
  }

  readonly #handleTabChange = () => {
    if (document.hidden) {
      // Tab is hidden, pause monitoring
      this.#stopBufferMonitoring()
      return
    }

    // Rejoin the live edge
    const buffered = this.#video.buffered
    if (buffered.length > 0) {
      logger.log('buffer', 'Tab became visible, seeking to live edge')
      const last = buffered.length - 1
      this.#video.currentTime = Math.max(buffered.end(last) - this.#config.liveEdgeDelay, buffered.start(last))
      this.#video.playbackRate = this.#originalPlaybackRate
      this.#catchingUp = false
      this.#video.play().catch((e) => logger.warn('buffer', 'play() after becoming visible failed', e))
    }

    // Tab is visible, resume monitoring
    this.#startBufferMonitoring()
  }

  readonly #handlePause = () => {
    logger.log('buffer', 'Video is paused')
    this.#resetPlaybackRate()
  }

  readonly #handlePlay = () => {
    logger.log('buffer', 'Video is playing')
    this.#originalPlaybackRate = this.#video.playbackRate
  }

  readonly #handleWaiting = () => {
    logger.log('buffer', 'Video is waiting for data')
    this.#checkBufferedRegions()
  }

  readonly #handleStalled = () => {
    logger.log('buffer', 'Video stalled event fired')
    this.#checkBufferedRegions()
  }

  #startBufferMonitoring() {
    this.#stopBufferMonitoring()
    this.#bufferCheckInterval = setInterval(() => {
      if (this.#disposed) return
      this.#periodicBufferCheck()
    }, this.#config.bufferCheckInterval)
  }

  #stopBufferMonitoring() {
    clearInterval(this.#bufferCheckInterval)
    this.#bufferCheckInterval = undefined
  }

  #periodicBufferCheck() {
    // Only check for live streams
    if (!this.#video.duration || isFinite(this.#video.duration)) return

    this.#checkBufferedRegions(false)
  }

  #checkBufferedRegions(logDetails = true) {
    const buffered = this.#video.buffered
    const currentTime = this.#video.currentTime

    if (buffered.length === 0) {
      logger.log('buffer', 'No buffered data available')
      return
    }

    if (logDetails) {
      logger.log('buffer', 'Checking buffered regions:')
      for (let i = 0; i < buffered.length; i++) {
        logger.log('buffer', `  Range ${i}: ${buffered.start(i).toFixed(2)}s - ${buffered.end(i).toFixed(2)}s`)
      }
    }

    const live = !isFinite(this.#video.duration)
    const decision = gapSeek(currentTime, buffered, {
      stallThreshold: this.#config.stallThreshold,
      liveEdgeDelay: this.#config.liveEdgeDelay,
      live,
    })

    if (!decision.seek) {
      // For live streams, check if we need to catch up to live edge
      if (live) this.#maintainLiveEdgeDelay()
      return
    }

    // Perform the seek, only if targetTime is ahead of currentTime
    if (decision.targetTime <= currentTime) return
    logger.log(
      'buffer',
      `Seeking over a gap from ${currentTime.toFixed(2)}s to buffered media at ${decision.targetTime.toFixed(2)}s`,
    )
    this.#video.currentTime = decision.targetTime

    // Resume the video if it was paused
    if (this.#video.paused) {
      this.#video
        .play()
        .then(() => logger.log('buffer', 'Video was paused and now playing...'))
        .catch((e) => logger.warn('buffer', 'Video was paused and could not play it...', e))
    }
  }

  #maintainLiveEdgeDelay() {
    const buffered = this.#video.buffered
    if (buffered.length === 0) return

    // Get the end of the last buffered range (live edge)
    const bufferEdge = buffered.end(buffered.length - 1)
    const currentLatency = bufferEdge - this.#video.currentTime
    const targetDistance = this.#config.liveEdgeDelay

    // Use playback rate adjustment to catch up instead of seeking
    if (currentLatency > targetDistance + this.#config.liveEdgeTolerance) {
      // We're behind but close, use catchup speed
      if (!this.#catchingUp) {
        logger.log(
          'buffer',
          `Too far from live edge (${currentLatency.toFixed(2)}s), catching up at ${this.#config.catchupPlaybackRate}x speed`,
        )
        this.#catchingUp = true
        this.#catchingDown = false
        this.#video.playbackRate = this.#config.catchupPlaybackRate
      }
    } else if (currentLatency < targetDistance - this.#config.liveEdgeTolerance) {
      // We're too close to the live edge, slow down slightly
      if (!this.#catchingDown) {
        const slowdownRate = 1 - (this.#config.catchupPlaybackRate - 1)
        logger.log(
          'buffer',
          `Close to live edge (${currentLatency.toFixed(2)}s), slowing down to ${slowdownRate.toFixed(2)}x speed`,
        )
        this.#catchingUp = false
        this.#catchingDown = true
        this.#video.playbackRate = slowdownRate
      }
    } else if (
      (this.#catchingUp || this.#catchingDown) &&
      Math.abs(currentLatency - targetDistance) < this.#config.liveEdgeTolerance
    ) {
      // We've reached the target distance, return to normal speed
      logger.log(
        'buffer',
        `Reached target distance from live edge (${currentLatency.toFixed(2)}s), returning to normal speed`,
      )
      this.#resetPlaybackRate()
    }
  }

  #resetPlaybackRate() {
    if (this.#catchingUp || this.#catchingDown || this.#video.playbackRate !== this.#originalPlaybackRate) {
      this.#video.playbackRate = this.#originalPlaybackRate
      this.#catchingUp = false
      this.#catchingDown = false
      logger.log('buffer', `Playback rate reset to ${this.#originalPlaybackRate}x`)
    }
  }

  dispose() {
    if (this.#disposed) return
    this.#disposed = true

    // Reset playback rate before disposing
    this.#resetPlaybackRate()

    this.#video.removeEventListener('pause', this.#handlePause)
    this.#video.removeEventListener('play', this.#handlePlay)
    this.#video.removeEventListener('waiting', this.#handleWaiting)
    this.#video.removeEventListener('stalled', this.#handleStalled)
    document.removeEventListener('visibilitychange', this.#handleTabChange)

    this.#stopBufferMonitoring()
  }
}

if (import.meta.vitest) {
  const { describe, it, expect } = import.meta.vitest
  const ranges = (...r: [number, number][]): RangesLike => ({
    length: r.length,
    start: (i) => r[i]![0],
    end: (i) => r[i]![1],
  })
  const live = { stallThreshold: 0.5, liveEdgeDelay: 0.6, live: true }

  describe('gapSeek', () => {
    it('stays inside a range away from its end', () => {
      expect(gapSeek(1, ranges([0, 5]), live)).toEqual({ seek: false })
    })
    it('jumps the gap to the next range near the end of the current one', () => {
      expect(gapSeek(4.8, ranges([0, 5], [5.3, 9]), live)).toEqual({ seek: true, targetTime: 5.3 })
    })
    it('stays when no later range exists', () => {
      expect(gapSeek(4.8, ranges([0, 5]), live)).toEqual({ seek: false })
    })
    it('outside every range, seeks behind the live edge of the last range', () => {
      expect(gapSeek(20, ranges([0, 5], [10, 15]), live)).toEqual({ seek: true, targetTime: 14.4 })
    })
    it('never seeks before the start of the last range', () => {
      expect(gapSeek(20, ranges([14.8, 15]), live)).toEqual({ seek: true, targetTime: 14.8 })
    })
    it('for VOD, seeks to the nearest range boundary', () => {
      expect(gapSeek(7, ranges([0, 5], [9, 12]), { ...live, live: false })).toEqual({ seek: true, targetTime: 5 })
    })
  })
}
