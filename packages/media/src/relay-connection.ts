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

import { FetchObject, logger, MOQtailClient, SubgroupObject } from 'moqtail'

/**
 * One MOQT session with the relay a viewer watches from: the player subscribes to the catalog
 * and media on it, and CMCD targets without a `connectionUri` publish on it (MSF-01 §5.2.36).
 * Its owner disconnects it; the player and the CMCD session never do.
 */
export interface RelayConnection {
  readonly url: string
  readonly client: MOQtailClient
  /** Resolves with the reason once the session ends, whoever ended it. */
  readonly closed: Promise<unknown>
  /** Ends the session: for the owner only. */
  close(): Promise<void>
}

/** The part of {@link MOQtailClient} {@link closeClient} uses. */
export type ClosableClient = Pick<MOQtailClient, 'disconnect' | 'webTransport'>

/**
 * Disconnects `client`, then closes its WebTransport session. The pinned moqtail-ts
 * `disconnect()` never closes it, so the session would stay open
 * until the page unloads. Drop the `close()` once the pin has the fix.
 */
export async function closeClient(client: ClosableClient): Promise<void> {
  await client.disconnect().catch((error) => logger.debug('relay', 'disconnect failed', error))
  try {
    client.webTransport.close()
  } catch (error) {
    // Already closed: by the peer, or by a disconnect() that does it.
    logger.debug('relay', 'WebTransport close failed', error)
  }
}

export interface ConnectRelayOptions {
  /** Called with the payload size of every object received on the session. */
  onBytesReceived?: (bytes: number) => void
  /** Opens the MOQT session. Defaults to {@link MOQtailClient.new}. */
  connect?: (url: string) => Promise<MOQtailClient>
}

const connectLogged = (url: string) =>
  MOQtailClient.new({
    url,
    callbacks: {
      onMessageSent: (msg) => logger.debug('relay', `control →relay: ${msg.constructor.name}`),
      onMessageReceived: (msg) => logger.debug('relay', `control ←relay: ${msg.constructor.name}`),
    },
  })

/**
 * Connects to the relay at `url`. The connection takes the client's session-wide callbacks,
 * `onDataReceived` and `onSessionTerminated`, which hold one handler each: its users watch
 * `closed` instead.
 */
export async function connectRelay(
  url: string,
  { onBytesReceived, connect = connectLogged }: ConnectRelayOptions = {},
): Promise<RelayConnection> {
  logger.log('relay', `Connecting to relay: ${url}`)
  const client = await connect(url)
  logger.log('relay', 'Connected to relay')
  const closed = new Promise<unknown>((resolve) => {
    client.onSessionTerminated = resolve
  })
  client.onDataReceived = (data) => {
    if ((data instanceof SubgroupObject || data instanceof FetchObject) && data.payload) {
      onBytesReceived?.(data.payload.byteLength)
    }
  }
  return { url, client, closed, close: () => closeClient(client) }
}

if (import.meta.vitest) {
  const { describe, it, expect } = import.meta.vitest

  /** A client whose callbacks the test fires itself; `log` records how it was ended. */
  const fakeClient = () => {
    const log: string[] = []
    const client: {
      log: string[]
      onDataReceived?: (data: unknown) => void
      onSessionTerminated?: (reason?: unknown) => void
      disconnect: () => Promise<void>
      webTransport: { close: () => void }
    } = {
      log,
      disconnect: async () => void log.push('disconnect'),
      webTransport: { close: () => void log.push('close') },
    }
    return client
  }
  const object = (type: typeof SubgroupObject | typeof FetchObject, payload: Uint8Array | null) =>
    Object.create(type.prototype, { payload: { value: payload } }) as unknown

  describe('connectRelay', () => {
    it('counts the payload bytes of the objects received', async () => {
      const client = fakeClient()
      const counted: number[] = []
      await connectRelay('moqt://relay.test', {
        onBytesReceived: (bytes) => counted.push(bytes),
        connect: async () => client as unknown as MOQtailClient,
      })
      client.onDataReceived?.(object(SubgroupObject, new Uint8Array(3)))
      client.onDataReceived?.(object(FetchObject, new Uint8Array(5)))
      client.onDataReceived?.(object(SubgroupObject, null))
      client.onDataReceived?.({ payload: new Uint8Array(7) })
      expect(counted).toEqual([3, 5])
    })

    it('resolves closed with the reason the session ended', async () => {
      const client = fakeClient()
      const connection = await connectRelay('moqt://relay.test', {
        connect: async () => client as unknown as MOQtailClient,
      })
      expect(connection.url).toBe('moqt://relay.test')
      expect(connection.client).toBe(client)
      const reason = new Error('relay went away')
      client.onSessionTerminated?.(reason)
      await expect(connection.closed).resolves.toBe(reason)
    })

    it('close disconnects, then closes the WebTransport session', async () => {
      const client = fakeClient()
      const connection = await connectRelay('moqt://relay.test', {
        connect: async () => client as unknown as MOQtailClient,
      })
      await connection.close()
      expect(client.log).toEqual(['disconnect', 'close'])
    })

    it('closeClient survives a session that is already closed', async () => {
      const client = fakeClient()
      client.webTransport.close = () => {
        throw new Error('already closed')
      }
      await expect(closeClient(client as unknown as ClosableClient)).resolves.toBeUndefined()
      expect(client.log).toEqual(['disconnect'])
    })
  })
}
