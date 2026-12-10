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
// Manual testing: a throwaway Chrome with one Publish tab, watch tabs and the Grafana dashboard.
//
// Needs the stack from README.md "Run it", then: node dev/manual/open-tabs.mjs [tabs]
//   tabs         the Publish tab plus tabs - 1 watch tabs, default 4
//   CHROME       the Chrome binary (split view needs Chrome 155+); default: Chrome Canary's macOS
//                path. Elsewhere, set it, e.g. Linux `google-chrome-canary` (on PATH), Windows
//                `%LOCALAPPDATA%\Google\Chrome SxS\Application\chrome.exe`. Tried on macOS only.
//   APP_URL      default http://localhost:5173/
//   GRAFANA_URL  default http://localhost:3000/d/cmcd
//
// Window 1 opens on the Publish tab. Pick the sources and click Go Live: 5 s later the script opens
// the watch tabs on the Watch URL, in split views [publish | watch 1], [watch 2 | watch 3], …, and
// clicks Connect in each. Window 2 shows the dashboard. The dashboard window takes the top 70% of
// the screen, window 1 the bottom 90%, in front. Press Ctrl-C to quit: the script closes the app
// tabs one at a time, then Chrome, and removes the temporary profile. Closing Chrome yourself ends
// every relay session at once: relays before moqtail c0621f3 could deadlock on that.
//
// The profile is new, not --guest: guest mode disables extensions, and Chrome creates split views
// only for an extension (chrome.tabs.create splitWithTabId). The script loads a generated one over
// CDP (Extensions.loadUnpacked, which needs --remote-debugging-pipe).
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TABS = Number(process.argv[2] ?? 4)
if (!Number.isInteger(TABS) || TABS < 2)
  throw new Error(`tabs must be an integer of at least 2, not ${process.argv[2]}`)
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary'
const APP_URL = process.env.APP_URL ?? 'http://localhost:5173/'
const GRAFANA_URL = process.env.GRAFANA_URL ?? 'http://localhost:3000/d/cmcd'
// From Go Live to opening the watch tabs.
const WATCH_DELAY_MS = 5000
// Between closing two app tabs on quit. Relays before moqtail c0621f3 could deadlock when two
// sessions that published tracks ended together; the relay's cleanup of one takes a few ms.
// The gap also keeps the ends apart when the relay finds a closed session only by its idle timeout.
const CLOSE_GAP_MS = 1000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await fetch(APP_URL).catch(() => {
  throw new Error(`nothing answers on ${APP_URL}: start the stack (README.md "Run it") or set APP_URL`)
})

const profile = mkdtempSync(join(tmpdir(), 'demo-cmcd-chrome-'))
const extension = join(profile, 'split-helper')
mkdirSync(extension)
writeFileSync(
  join(extension, 'manifest.json'),
  JSON.stringify({
    manifest_version: 3,
    name: 'split-helper',
    version: '1',
    permissions: ['tabs'],
    background: { service_worker: 'worker.js' },
  }),
)
writeFileSync(join(extension, 'worker.js'), '// Driven over CDP by dev/manual/open-tabs.mjs.\n')

const chrome = spawn(
  CHROME,
  [
    `--user-data-dir=${profile}`,
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    '--webtransport-developer-mode',
    '--no-first-run',
    '--no-default-browser-check',
    APP_URL,
  ],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
)
chrome.on('error', (err) => {
  console.error(`cannot start ${CHROME}: ${err.message}; set CHROME to a Chrome binary`)
  rmSync(profile, { recursive: true, force: true })
  process.exit(1)
})
chrome.on('exit', () => {
  rmSync(profile, { recursive: true, force: true })
  process.exit()
})

// CDP over the pipe: JSON messages separated by NUL; sessionId addresses an attached target.
let lastId = 0
let received = ''
const pending = new Map()
chrome.stdio[4].on('data', (data) => {
  received += data
  for (let end; (end = received.indexOf('\0')) >= 0; received = received.slice(end + 1)) {
    const message = JSON.parse(received.slice(0, end))
    pending.get(message.id)?.(message)
    pending.delete(message.id)
  }
})
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = ++lastId
    pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)))
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0')
  })
const attach = async (targetId) => {
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  return { sessionId, evaluate }
}
const target = async (match) => {
  for (;;) {
    const found = (await send('Target.getTargets')).targetInfos.find(match)
    if (found) return found.targetId
    await sleep(250)
  }
}
// The first truthy value of expression, or null after timeoutMs.
const poll = async ({ evaluate }, expression, timeoutMs = Infinity) => {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(500)) {
    const value = await evaluate(expression).catch(() => null)
    if (value) return value
  }
  return null
}
const button = (text) =>
  `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)})`
// A real click: el.click() carries no user activation, which playback needs.
const click = async ({ sessionId }, [x, y]) => {
  for (const type of ['mousePressed', 'mouseReleased'])
    await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId)
}

// Closes the app tabs one at a time, watch tabs first (no viewer then reports the publisher going
// away), then Chrome. Runs once; a second Ctrl-C kills Chrome at once.
let publishTarget
let quitting = false
const quit = async () => {
  if (quitting) return
  quitting = true
  try {
    if (publishTarget === undefined) return
    const pages = (await send('Target.getTargets')).targetInfos.filter(
      (t) => t.type === 'page' && t.url.startsWith(APP_URL),
    )
    const order = [
      ...pages.filter((t) => t.targetId !== publishTarget),
      ...pages.filter((t) => t.targetId === publishTarget),
    ]
    for (const [i, { targetId }] of order.entries()) {
      if (i > 0) await sleep(CLOSE_GAP_MS)
      await send('Target.closeTarget', { targetId })
    }
  } finally {
    chrome.kill()
  }
}
process.on('SIGINT', () => (quitting ? chrome.kill() : quit()))

// On a failure, quit() closes the tabs and Chrome, and the exit handler removes the profile.
try {
  const { id: extensionId } = await send('Extensions.loadUnpacked', { path: extension })
  const tabs = await attach(await target((t) => t.url.startsWith(`chrome-extension://${extensionId}/`)))
  publishTarget = await target((t) => t.type === 'page' && t.url.startsWith(APP_URL))
  const publish = await attach(publishTarget)
  await poll(publish, `(b => b && (b.click(), true))(${button('Publish')})`)
  const { targetId: dashboardTarget } = await send('Target.createTarget', {
    url: GRAFANA_URL,
    newWindow: true,
    background: true,
  })

  // The screen without the menu bar and dock: the dashboard window on top, window 1 at the bottom.
  const screen = await publish.evaluate(
    `({ left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight })`,
  )
  for (const [targetId, top, height] of [
    [dashboardTarget, 0, 0.9],
    [publishTarget, 0.1, 0.9],
  ]) {
    const { windowId } = await send('Browser.getWindowForTarget', { targetId })
    await send('Browser.setWindowBounds', {
      windowId,
      bounds: {
        left: screen.left,
        top: Math.round(screen.top + top * screen.height),
        width: screen.width,
        height: Math.round(height * screen.height),
      },
    })
  }
  await send('Page.bringToFront', {}, publish.sessionId)

  console.log('Publish tab open: pick the sources and click Go Live.')
  const watchUrl = await poll(
    publish,
    `document.querySelector('button[title="Copy watch URL"]')?.parentElement.previousElementSibling.textContent`,
  )
  console.log(`Live; opening ${TABS - 1} watch tabs on ${watchUrl} in ${WATCH_DELAY_MS / 1000} s`)
  await sleep(WATCH_DELAY_MS)

  // Inside the extension: tabs after the Publish tab, each second one split with the tab before it.
  // Chrome 154 has splitViewId but ignores splitWithTabId: check that the Publish tab got split.
  const split = await tabs.evaluate(`(async () => {
    const [publish] = (await chrome.tabs.query({ url: ${JSON.stringify(APP_URL + '*')} }))
    const canSplit = 'splitViewId' in publish
    let previous = publish
    for (let i = 1; i < ${TABS}; i++) {
      const pair = i % 2 === 1 && canSplit ? { splitWithTabId: previous.id } : {}
      previous = await chrome.tabs.create({ windowId: publish.windowId, url: ${JSON.stringify(watchUrl)}, active: false, ...pair })
    }
    await chrome.tabs.update(publish.id, { active: true })
    return ((await chrome.tabs.get(publish.id)).splitViewId ?? -1) !== -1
  })()`)
  if (!split) console.warn('This Chrome has no split view (Chrome 155+): the tabs are not paired.')

  // Each watch tab in front while it connects: Chrome defers media in a tab never shown.
  let watchTabs = []
  while (watchTabs.length < TABS - 1) {
    await sleep(250)
    watchTabs = (await send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page' && t.url === watchUrl)
  }
  for (const [i, { targetId }] of watchTabs.entries()) {
    const watch = await attach(targetId)
    await send('Page.bringToFront', {}, watch.sessionId)
    const center = await poll(
      watch,
      `(b => { if (!b || b.disabled) return null; const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })(${button('Connect')})`,
      20000,
    )
    if (center) await click(watch, center)
    const playing =
      center &&
      (await poll(watch, `(v => v && !v.paused && v.currentTime > 0)(document.querySelector('video'))`, 20000))
    const status = !center ? 'no Connect button after 20 s' : playing ? 'playing' : 'not playing after 20 s'
    console.log(`watch ${i + 1}/${TABS - 1}: ${status}`)
  }
  await send('Page.bringToFront', {}, publish.sessionId)
  console.log('Press Ctrl-C to quit (closing Chrome yourself can stall the relay).')
} catch (err) {
  // While quitting, the steps above fail on the tabs quit() closes: not an error.
  if (!quitting) {
    console.error(err.message)
    process.exitCode = 1
  }
  await quit()
}
