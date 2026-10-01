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

/** The part of a SourceBuffer {@link appendSegment} uses; tests supply a fake. */
export type SourceBufferLike = Pick<
  SourceBuffer,
  'appendBuffer' | 'remove' | 'updating' | 'buffered' | 'addEventListener' | 'removeEventListener'
>

/** Media kept behind the playhead when the browser runs out of buffer space, in seconds. */
export const BACK_BUFFER_S = 10

/**
 * Appends one segment once any update in progress has finished. When the browser is out of
 * buffer space (`QuotaExceededError`), removes media older than {@link BACK_BUFFER_S} before
 * `currentTime` and retries once. Any other failure is thrown.
 */
export async function appendSegment(buffer: SourceBufferLike, data: BufferSource, currentTime: number): Promise<void> {
  await settled(buffer)
  try {
    buffer.appendBuffer(data)
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') throw error
    const start = buffer.buffered.length > 0 ? buffer.buffered.start(0) : undefined
    const end = currentTime - BACK_BUFFER_S
    if (start === undefined || end <= start) throw error
    buffer.remove(start, end)
    await settled(buffer)
    buffer.appendBuffer(data)
  }
  await settled(buffer)
}

/** Resolves once `buffer` is not updating; rejects if the update fails. */
function settled(buffer: SourceBufferLike): Promise<void> {
  if (!buffer.updating) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const done = () => {
      buffer.removeEventListener('updateend', done)
      buffer.removeEventListener('error', failed)
      resolve()
    }
    const failed = () => {
      buffer.removeEventListener('updateend', done)
      buffer.removeEventListener('error', failed)
      reject(new Error('SourceBuffer update failed'))
    }
    buffer.addEventListener('updateend', done)
    buffer.addEventListener('error', failed)
  })
}

if (import.meta.vitest) {
  const { describe, it, expect } = import.meta.vitest

  class FakeSourceBuffer extends EventTarget {
    updating = false
    full = false
    appended = 0
    removed: [number, number][] = []
    ranges: [number, number][] = [[0, 60]]
    get buffered() {
      const r = this.ranges
      return { length: r.length, start: (i: number) => r[i]![0], end: (i: number) => r[i]![1] } as TimeRanges
    }
    #update() {
      this.updating = true
      queueMicrotask(() => {
        this.updating = false
        this.dispatchEvent(new Event('updateend'))
      })
    }
    appendBuffer() {
      if (this.full) {
        this.full = false
        throw new DOMException('full', 'QuotaExceededError')
      }
      this.appended++
      this.#update()
    }
    remove(start: number, end: number) {
      this.removed.push([start, end])
      this.#update()
    }
  }

  describe('appendSegment', () => {
    it('waits for an update in progress, then appends', async () => {
      const buffer = new FakeSourceBuffer()
      buffer.appendBuffer()
      await appendSegment(buffer, new Uint8Array(1), 30)
      expect(buffer.appended).toBe(2)
      expect(buffer.updating).toBe(false)
    })
    it('evicts the back buffer once on QuotaExceededError', async () => {
      const buffer = new FakeSourceBuffer()
      buffer.full = true
      await appendSegment(buffer, new Uint8Array(1), 30)
      expect(buffer.removed).toEqual([[0, 30 - BACK_BUFFER_S]])
      expect(buffer.appended).toBe(1)
    })
    it('throws when nothing behind the playhead can be evicted', async () => {
      const buffer = new FakeSourceBuffer()
      buffer.full = true
      await expect(appendSegment(buffer, new Uint8Array(1), 5)).rejects.toThrow('full')
    })
  })
}
