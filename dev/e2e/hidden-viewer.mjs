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
// E2E: Test Source publisher + viewer in a throwaway Chrome; hide both, check the viewer keeps playing.
//
// Needs the stack from docs/README.md "Run it" (relay, collector, compose, vite dev server) and a
// throwaway Chrome:
//   chrome --user-data-dir=<tmp> --remote-debugging-port=9333 --webtransport-developer-mode --no-first-run
// then: node dev/e2e/hidden-viewer.mjs   (HIDDEN_MS sets the hidden time, default 60000)

// Endpoints; the defaults match docs/README.md "Run it".
const port = Number(process.env.CDP_PORT ?? 9333)
const app = process.env.APP_URL ?? 'http://localhost:5173/'
const relay = process.env.RELAY_URL ?? 'moqt://localhost:4433'
const collector = process.env.COLLECTOR_URL ?? 'moqt://localhost:4443'
const HIDDEN_MS = Number(process.env.HIDDEN_MS ?? 60000)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const conn = (url) =>
  new Promise((res) => {
    const ws = new WebSocket(url)
    let id = 0
    const pending = new Map()
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data)
      if (pending.has(d.id)) {
        pending.get(d.id)(d)
        pending.delete(d.id)
      }
    }
    ws.onopen = () =>
      res({
        send: (method, params = {}) =>
          new Promise((r) => {
            const i = ++id
            pending.set(i, r)
            ws.send(JSON.stringify({ id: i, method, params }))
          }),
      })
  })
const browser = await conn((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl)
async function open(url) {
  const {
    result: { targetId },
  } = await browser.send('Target.createTarget', { url })
  const t = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.id === targetId)
  const page = await conn(t.webSocketDebuggerUrl)
  page.targetId = targetId
  page.ev = async (expr) => {
    const r = await page.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails))
    return r.result.result.value
  }
  await sleep(2500)
  return page
}
const helpers = `
  window.__set = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  window.__btn = t => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === t);
`

// Publisher
const pub = await open(app)
await pub.ev(helpers + `__btn('Publish').click()`)
await sleep(500)
const ns = await pub.ev(`
  __set(document.querySelector('input[placeholder="https://relay.example.com:443"]'), ${JSON.stringify(relay)});
  [...document.querySelectorAll('span')].find(s => s.textContent === 'Test Source').closest('div').click();
  __set(document.querySelector('input[placeholder^="moqt://collector.example.com"]'), ${JSON.stringify(collector)});
  document.querySelector('input[placeholder="moqtail/blue-fox"]').value`)
await sleep(300)
await pub.ev(`__btn('Go Live').click()`)
await sleep(5000)
console.log(
  'publisher:',
  ns,
  await pub.ev(`document.body.innerText.includes('Stop') ? 'live' : document.body.innerText.slice(0, 300)`),
)

// Viewer
const view = await open(app)
await view.send('Page.bringToFront')
const box = await view.ev(
  helpers +
    `
  __set(document.querySelector('input[type=url]'), ${JSON.stringify(relay)});
  __set(document.querySelector('input[placeholder="org/channel"]'), ${JSON.stringify(ns)});
  window.__log = [];
  const v = document.querySelector('video');
  for (const e of ['play', 'playing', 'pause', 'waiting']) v.addEventListener(e, () => __log.push([Math.round(performance.now()), e, document.hidden]));
  document.addEventListener('visibilitychange', () => __log.push([Math.round(performance.now()), 'vis', document.hidden]));
  const r = __btn('Connect').getBoundingClientRect(); [r.x + r.width / 2, r.y + r.height / 2]`,
)
await sleep(300)
for (const type of ['mousePressed', 'mouseReleased'])
  await view.send('Input.dispatchMouseEvent', { type, x: box[0], y: box[1], button: 'left', clickCount: 1 })
await sleep(8000)
const state = `(() => { const v = document.querySelector('video');
  const sid = (document.body.innerText.match(/sid ([0-9a-f-]{8,})/) || [])[1];
  return { hidden: document.hidden, paused: v.paused, t: +v.currentTime.toFixed(2), audioBytes: v.webkitAudioDecodedByteCount, videoBytes: v.webkitVideoDecodedByteCount,
    ahead: v.buffered.length ? +(v.buffered.end(v.buffered.length - 1) - v.currentTime).toFixed(2) : null,
    audioTracks: [...document.querySelectorAll('span')].filter(s => s.textContent === 'audio').length, sid, log: __log }; })()`
const visible = await view.ev(state)
console.log('viewer visible:', JSON.stringify(visible))

// Hide publisher and viewer behind a blank tab
const blank = await open('about:blank')
await blank.send('Page.bringToFront')
const t0 = Date.now()
await sleep(HIDDEN_MS)
const hidden = await view.ev(state)
console.log(
  'viewer hidden:',
  JSON.stringify({
    ...hidden,
    wall: +((Date.now() - t0) / 1000).toFixed(2),
    advanced: +(hidden.t - visible.t).toFixed(2),
  }),
)
console.log('VIEWER_SID', hidden.sid)
await browser.send('Target.closeTarget', { targetId: blank.targetId })
await view.send('Page.bringToFront')
await sleep(1500)
const shown = await view.ev(state)
console.log(
  'viewer shown again:',
  JSON.stringify({ hidden: shown.hidden, paused: shown.paused, t: shown.t, log: shown.log.slice(visible.log.length) }),
)
console.log(
  'cmcd target:',
  JSON.stringify(await view.ev(`(document.body.innerText.match(/.*cmcd\\/.*/g) || []).slice(0, 3)`)),
)
// Leaving the Watch tab quits playback: the last report (sta=q) goes out, then PUBLISH_DONE.
await view.ev(`__btn('Publish').click()`)
await sleep(8000)
console.log(
  'after quit:',
  JSON.stringify(await view.ev(`(document.body.innerText.match(/.*cmcd\\/.*/g) || []).slice(0, 3)`)),
)
process.exit(0)
