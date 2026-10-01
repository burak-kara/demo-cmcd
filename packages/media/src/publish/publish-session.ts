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

import { logger, MOQtailClient, RequestError, Tuple } from 'moqtail'
import { TrackChannel, type PublishClient } from './track-channel'

/** A MOQT connection that announces one namespace and publishes tracks under it. */
export class PublishSession {
  readonly #client: PublishClient
  readonly #namespace: string

  private constructor(client: PublishClient, namespace: string) {
    this.#client = client
    this.#namespace = namespace
  }

  static async open(
    relayUrl: string,
    namespace: string,
    connect: (url: string) => Promise<PublishClient> = (url) => MOQtailClient.new({ url }),
  ): Promise<PublishSession> {
    const client = await connect(relayUrl)
    const result = await client.publishNamespace(Tuple.fromUtf8Path(namespace))
    if (result instanceof RequestError) {
      await client.disconnect().catch((error) => logger.debug('publisher', 'disconnect failed', error))
      throw new Error(`PUBLISH_NAMESPACE ${namespace} rejected: ${result.reasonPhrase.phrase}`)
    }
    return new PublishSession(client, namespace)
  }

  track(name: string, priority: number): Promise<TrackChannel> {
    return TrackChannel.publish(this.#client, this.#namespace, name, priority)
  }

  async close(): Promise<void> {
    await this.#client
      .unpublishNamespace(Tuple.fromUtf8Path(this.#namespace))
      .catch((error) => logger.debug('publisher', 'unpublishNamespace failed', error))
    await this.#client.disconnect().catch((error) => logger.debug('publisher', 'disconnect failed', error))
  }
}
