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

/**
 * Decides which objects of one subscription are appended to its SourceBuffer. Objects of a group
 * arrive in order on their subgroup stream, but the streams of consecutive groups can interleave.
 * Decode time must only rise: an object is accepted when it starts a newer group (object 0) or
 * follows the last accepted object of the current group with a higher ID. MOQT object IDs may
 * skip, so a gap is not a loss. A frame that is truly missing is not detected here: MSE forces
 * a wait for the next keyframe only when the decode-time gap exceeds twice the frame duration,
 * so a single missing frame may show decoder artifacts until the next keyframe. Older groups,
 * and objects that do not advance the current group, are dropped.
 */
export class GroupSequencer {
  #group: bigint | undefined
  /** Last accepted object ID in `#group`. */
  #last = 0n

  accept(group: bigint, object: bigint): boolean {
    if (this.#group === undefined || group > this.#group) {
      if (object !== 0n) return false
      this.#group = group
      this.#last = 0n
      return true
    }
    if (group < this.#group || object <= this.#last) return false
    this.#last = object
    return true
  }
}

if (import.meta.vitest) {
  const { describe, it, expect } = import.meta.vitest
  const run = (seq: GroupSequencer, objects: [number, number][]) =>
    objects.map(([g, o]) => seq.accept(BigInt(g), BigInt(o)))

  describe('GroupSequencer', () => {
    it('accepts groups in order', () => {
      expect(
        run(new GroupSequencer(), [
          [0, 0],
          [0, 1],
          [1, 0],
          [1, 1],
        ]),
      ).toEqual([true, true, true, true])
    })
    it('drops an older group once a newer one started, object 0 included', () => {
      expect(
        run(new GroupSequencer(), [
          [1, 0],
          [0, 0],
          [0, 1],
          [1, 1],
        ]),
      ).toEqual([true, false, false, true])
    })
    it('accepts object IDs that skip, as MOQT allows', () => {
      expect(
        run(new GroupSequencer(), [
          [0, 0],
          [0, 2],
          [0, 3],
          [1, 0],
        ]),
      ).toEqual([true, true, true, true])
    })
    it('drops an object that does not advance its group', () => {
      expect(
        run(new GroupSequencer(), [
          [0, 0],
          [0, 2],
          [0, 1],
          [0, 2],
        ]),
      ).toEqual([true, true, false, false])
    })
    it('waits for the start of a group when joining', () => {
      expect(
        run(new GroupSequencer(), [
          [4, 3],
          [5, 0],
        ]),
      ).toEqual([false, true])
    })
  })
}
