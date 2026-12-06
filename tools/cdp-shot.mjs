// Headless Chrome screenshot helper via DevTools protocol.
// Usage: node tools/cdp-shot.mjs <url> <out.png> [width] [height] [js1.js,js2.js] [dark|light]
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync } from 'node:fs';
const [url, out, w = 1280, h = 800, js = '', scheme = 'dark'] = process.argv.slice(2);
const ch = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--disable-gpu', '--remote-debugging-port=9333', `--user-data-dir=${process.env.TEMP}/cdp-${Date.now()}`, `--window-size=${w},${h}`, 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let list;
for (let i = 0; i < 40; i++) { try { list = await (await fetch('http://127.0.0.1:9333/json')).json(); if (list.find(t => t.type === 'page')) break; } catch {} await sleep(250); }
const ws = new WebSocket(list.find(t => t.type === 'page').webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
let id = 0; const pend = {}; const log = [];
ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id && pend[d.id]) pend[d.id](d.result ?? d.error); if (d.method === 'Log.entryAdded') log.push('LOG ' + d.params.entry.text); if (d.method === 'Runtime.exceptionThrown') log.push('EXC ' + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text)); };
const send = (method, params = {}) => new Promise(r => { const i = ++id; pend[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: +w, height: +h, deviceScaleFactor: 2, mobile: +w < 600 });
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
await send('Page.navigate', { url });
await sleep(3500);
if (js) for (const f of js.split(',')) { const r = await send('Runtime.evaluate', { expression: readFileSync(f, 'utf8'), awaitPromise: true, returnByValue: true }); log.push('EVAL ' + JSON.stringify(r.result?.value ?? r)); await sleep(2000); }
const shot = await send('Page.captureScreenshot', { format: 'png' });
writeFileSync(out, Buffer.from(shot.data, 'base64'));
writeFileSync(out + '.log.txt', log.join('\n'));
ws.close(); ch.kill();
process.exit(0);
