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

// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CMSFTrack } from 'moqtail'
import { CmcdPlayerMetrics } from '../src/player-metrics'

function setup() {
  const video = document.createElement('video')
  const metrics = new CmcdPlayerMetrics(video, { contentId: 'moqtail/red-fox', targetLatencyMs: 600 })
  const onEvent = vi.fn()
  metrics.onEvent = onEvent
  const fire = (type: string) => video.dispatchEvent(new Event(type))
  return { video, metrics, onEvent, fire }
}

const track = (name: string, bitrate: number): CMSFTrack =>
  ({ name, role: 'video', packaging: 'cmaf', bitrate }) as CMSFTrack

describe('CmcdPlayerMetrics', () => {
  it('omits ltc when the publisher clock runs ahead of this one', () => {
    const { video, metrics } = setup()
    Object.defineProperty(video, 'currentTime', { value: 1, writable: true })
    // Stamped 5 s in the future: the publisher's clock is ahead of the viewer's.
    metrics.onMediaAppended({ role: 'video', bufferedEnd: 1, locTimestampMs: Date.now() + 5000 })
    const snap = metrics.snapshot()
    expect(snap.pt).toBeGreaterThan(Date.now())
    expect(snap.ltc).toBeUndefined()
  })

  it('reports pr 0 unless playing (CTA-5004-B pr)', () => {
    const { video, metrics, fire } = setup()
    expect(metrics.snapshot().pr).toBe(0)
    fire('playing')
    video.playbackRate = 1.05
    expect(metrics.snapshot().pr).toBe(1.05)
    fire('pause')
    expect(metrics.snapshot().pr).toBe(0)
  })

  it('moves through s, p, r and a, reporting ps on each change', () => {
    const { metrics, onEvent, fire } = setup()
    expect(metrics.state).toBe('s')
    fire('playing')
    fire('waiting')
    expect(metrics.state).toBe('r')
    fire('playing')
    fire('pause')
    expect(metrics.state).toBe('a')
    expect(onEvent.mock.calls.map((c) => c[0])).toEqual(['ps', 'ps', 'ps', 'ps'])
  })

  it('does not report a wait during a seek as a rebuffer', () => {
    const { video, metrics, onEvent, fire } = setup()
    fire('playing')
    onEvent.mockClear()
    Object.defineProperty(video, 'seeking', { value: true, configurable: true })
    fire('waiting')
    expect(metrics.state).toBe('p')
    expect(onEvent).not.toHaveBeenCalled()
    Object.defineProperty(video, 'seeking', { value: false, configurable: true })
    fire('playing')
    const snap = metrics.snapshot()
    expect(snap.bsa).toEqual([{ value: 0 }])
    expect(snap.starvationDurationsMs).toEqual([])
    // A wait after the seek completed is starvation.
    fire('waiting')
    expect(metrics.state).toBe('r')
  })

  it('reports a stall that outlasts a seek as a rebuffer', () => {
    const { video, metrics, onEvent, fire } = setup()
    fire('playing')
    Object.defineProperty(video, 'seeking', { value: true, configurable: true })
    fire('waiting')
    Object.defineProperty(video, 'seeking', { value: false, configurable: true })
    onEvent.mockClear()
    // The seek landed with no next frame (HAVE_CURRENT_DATA): no further `waiting` follows.
    Object.defineProperty(video, 'readyState', { value: 2, configurable: true })
    fire('seeked')
    expect(metrics.state).toBe('r')
    expect(onEvent.mock.calls.map((c) => c[0])).toEqual(['ps'])
    fire('playing')
    expect(metrics.snapshot().bsa).toEqual([{ value: 1 }])
  })

  it('does not report a seek that lands with the next frame as a rebuffer', () => {
    const { video, metrics, onEvent, fire } = setup()
    fire('playing')
    onEvent.mockClear()
    Object.defineProperty(video, 'readyState', { value: 3, configurable: true })
    fire('seeked')
    expect(metrics.state).toBe('p')
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('reports a reload as starting until playback resumes', () => {
    const { metrics, onEvent, fire } = setup()
    fire('playing')
    metrics.beginLoad()
    expect(metrics.state).toBe('s')
    expect(metrics.snapshot().pr).toBe(0)
    // Tearing down the old player pauses the element; that is not a user pause.
    fire('pause')
    expect(metrics.state).toBe('s')
    fire('playing')
    expect(metrics.state).toBe('p')
    expect(onEvent.mock.calls.map((c) => c[0])).toEqual(['ps', 'ps', 'ps'])
  })

  it('ends a rebuffer when a reload begins, so the switch is not starvation', () => {
    const { metrics, fire } = setup()
    fire('playing')
    fire('waiting')
    expect(metrics.snapshot().rebuffering).toBe(true)
    metrics.beginLoad()
    const snap = metrics.snapshot()
    expect(snap.rebuffering).toBe(false)
    expect(snap.starvationDurationsMs).toHaveLength(1)
    // The reload's own pause/waiting events are not rebuffers.
    fire('waiting')
    fire('playing')
    expect(metrics.snapshot().starvationDurationsMs).toHaveLength(1)
  })

  it('reports bc only when the selected bitrate changes', () => {
    const { metrics, onEvent } = setup()
    const low = track('video-low', 1_000_000)
    const high = track('video-high', 3_000_000)
    metrics.setTracks([low, high], { video: low })
    expect(onEvent).not.toHaveBeenCalled()
    metrics.setTracks([low, high], { video: low })
    expect(onEvent).not.toHaveBeenCalled()
    metrics.setTracks([low, high], { video: high })
    expect(onEvent).toHaveBeenCalledWith('bc')
    const snap = metrics.snapshot()
    expect(snap.br).toEqual([{ value: 3000, type: 'v' }])
    expect(snap.tb).toEqual([{ value: 3000, type: 'v' }])
    expect(snap.lb).toEqual([{ value: 1000, type: 'v' }])
  })

  it('ends a rebuffer on quit and on a fatal error', () => {
    for (const end of ['quit', 'error'] as const) {
      const { metrics, fire } = setup()
      fire('playing')
      fire('waiting')
      if (end === 'quit') metrics.quit()
      else metrics.error('MEDIA_ERR_3', true)
      const snap = metrics.snapshot()
      expect(snap.rebuffering).toBe(false)
      expect(snap.starvationDurationsMs).toHaveLength(1)
      expect(snap.bsa).toEqual([{ value: 1 }])
    }
  })

  it('reports an error with its code, then state f, and ignores pause after it', () => {
    const { metrics, onEvent, fire } = setup()
    fire('playing')
    onEvent.mockClear()
    metrics.error('MEDIA_ERR_3', true)
    fire('pause')
    expect(onEvent.mock.calls).toEqual([['e', { ec: [{ value: 'MEDIA_ERR_3' }] }], ['ps']])
    expect(metrics.state).toBe('f')
  })

  it('reports m and um only when muting actually changes', () => {
    const { video, onEvent } = setup()
    video.volume = 0.5
    video.dispatchEvent(new Event('volumechange'))
    video.muted = true
    video.dispatchEvent(new Event('volumechange'))
    video.volume = 0.2
    video.dispatchEvent(new Event('volumechange'))
    video.muted = false
    video.dispatchEvent(new Event('volumechange'))
    expect(onEvent.mock.calls.map((c) => c[0])).toEqual(['m', 'um'])
  })

  it('fixes msd at the first playing event', () => {
    vi.useFakeTimers()
    try {
      const { metrics, fire } = setup()
      vi.advanceTimersByTime(800)
      fire('playing')
      vi.advanceTimersByTime(5000)
      fire('waiting')
      fire('playing')
      expect(metrics.snapshot().msd).toBe(800)
    } finally {
      vi.useRealTimers()
    }
  })

  it('derives ltc and pt from LOC timestamps, preferring video and resetting on a seek back', () => {
    const { video, metrics } = setup()
    Object.defineProperty(video, 'currentTime', { value: 1, writable: true })
    const now = Date.now()
    metrics.onMediaAppended({ role: 'audio', bufferedEnd: 2, locTimestampMs: now - 9000 })
    metrics.onMediaAppended({ role: 'video', bufferedEnd: 2, locTimestampMs: now - 1000 })
    // Audio no longer drives the mapping once video arrived.
    metrics.onMediaAppended({ role: 'audio', bufferedEnd: 3, locTimestampMs: now - 99_000 })
    let snap = metrics.snapshot()
    // The playhead is 1 s behind the buffered end stamped now - 1000.
    expect(snap.pt).toBe(now - 2000)
    expect(snap.ltc).toBeGreaterThanOrEqual(2000)

    // A buffered end moving backwards means a new timeline.
    metrics.onMediaAppended({ role: 'video', bufferedEnd: 1.5, locTimestampMs: now - 500 })
    snap = metrics.snapshot()
    expect(snap.pt).toBe(now - 1000)
  })

  it('keeps counting dropped frames across a reload', () => {
    const { video, metrics } = setup()
    let dropped = 4
    Object.defineProperty(video, 'getVideoPlaybackQuality', {
      value: () => ({ droppedVideoFrames: dropped }),
    })
    metrics.beginLoad()
    // A new source restarts the element's counter.
    dropped = 1
    expect(metrics.snapshot().dfa).toBe(5)
  })

  describe('fullscreen', () => {
    const fullscreen = (el: Element | null) => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => el })
      document.dispatchEvent(new Event('fullscreenchange'))
    }
    afterEach(() => fullscreen(null))

    it('reports pe on entering fullscreen and pc on leaving it', () => {
      const { video, onEvent } = setup()
      fullscreen(video)
      expect(onEvent).toHaveBeenCalledExactlyOnceWith('pe')
      onEvent.mockClear()
      fullscreen(null)
      expect(onEvent).toHaveBeenCalledExactlyOnceWith('pc')
    })

    it('reports pe when an ancestor of the video goes fullscreen', () => {
      const { video, onEvent } = setup()
      const wrapper = document.createElement('div')
      wrapper.append(video)
      fullscreen(wrapper)
      expect(onEvent).toHaveBeenCalledExactlyOnceWith('pe')
    })

    it('ignores fullscreen of an unrelated element', () => {
      const { onEvent } = setup()
      const other = document.createElement('div')
      fullscreen(other)
      fullscreen(null)
      expect(onEvent).not.toHaveBeenCalled()
    })

    it('stops reporting fullscreen changes after dispose', () => {
      const { video, metrics, onEvent } = setup()
      metrics.dispose()
      fullscreen(video)
      fullscreen(null)
      expect(onEvent).not.toHaveBeenCalled()
    })
  })

  it('stops reporting after dispose', () => {
    const { metrics, onEvent, fire } = setup()
    metrics.dispose()
    fire('playing')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(onEvent).not.toHaveBeenCalled()
  })
})
