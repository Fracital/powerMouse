import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let workerMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ce-lifecycle-'));
	const workerOut = path.join(tmpDir, 'vdomWorker.mjs');
	await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/vdom/vdomWorker.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: workerOut,
		logLevel: 'silent',
	});
	workerMod = await import(pathToFileURL(workerOut).href);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

function runBridgeHtml(tabId, html) {
	const runtime = new workerMod.VdomWorkerRuntime(() => {}, {
		useWireProtocol: false,
	});
	runtime.handleMessage({
		type: 'INIT',
		tabId,
		url: 'https://www.youtube.com/@tutorialismic',
		viewportWidth: 1280,
		viewportHeight: 800,
		html,
	});
	const out = runtime.doc.getElementById('out');
	assert.ok(out, '#out must exist');
	return JSON.parse(out.textContent);
}

describe('Custom element connected/disconnected lifecycle re-entrancy', () => {
	test('ancestor connectedCallback reparenting a descendant runs descendant connectedCallback once and disconnectedCallback 0 times', () => {
		const html =
			'<!doctype html><html><head></head><body><div id="out"></div><script>' +
			'const log = [];' +
			'let childConnected = 0;' +
			'let childDisconnected = 0;' +
			'class XChild extends HTMLElement {' +
			'  connectedCallback() { childConnected++; log.push("child:connect"); }' +
			'  disconnectedCallback() { childDisconnected++; log.push("child:disconnect"); }' +
			'}' +
			'class XHost extends HTMLElement {' +
			'  connectedCallback() {' +
			'    log.push("host:connect");' +
			'    const slot = document.createElement("div");' +
			'    slot.id = "reparent-target";' +
			'    this.appendChild(slot);' +
			'    const child = this.querySelector("x-child");' +
			'    if (child && child.parentNode !== slot) {' +
			'      slot.appendChild(child);' +
			'    }' +
			'  }' +
			'}' +
			'customElements.define("x-child", XChild);' +
			'customElements.define("x-host", XHost);' +
			'const host = document.createElement("x-host");' +
			'const child = document.createElement("x-child");' +
			'host.appendChild(child);' +
			'document.body.appendChild(host);' +
			'document.getElementById("out").textContent = JSON.stringify({' +
			'  childConnected,' +
			'  childDisconnected,' +
			'  log,' +
			'  parentId: child.parentNode && child.parentNode.id,' +
			'});' +
			'</script></body></html>';

		const result = runBridgeHtml('ce-reparent-reentrancy', html);
		assert.equal(result.childConnected, 1);
		assert.equal(result.childDisconnected, 0);
		assert.equal(result.parentId, 'reparent-target');
		assert.deepEqual(result.log, ['host:connect', 'child:connect']);
	});

	test('subsequent genuine removeChild then appendChild alternates disconnectedCallback and connectedCallback once each', () => {
		const html =
			'<!doctype html><html><head></head><body><div id="out"></div><script>' +
			'const events = [];' +
			'class XItem extends HTMLElement {' +
			'  connectedCallback() { events.push("connect"); }' +
			'  disconnectedCallback() { events.push("disconnect"); }' +
			'}' +
			'class XWrapper extends HTMLElement {' +
			'  connectedCallback() {' +
			'    const inner = document.createElement("div");' +
			'    this.appendChild(inner);' +
			'    const item = this.querySelector("x-item");' +
			'    if (item) inner.appendChild(item);' +
			'  }' +
			'}' +
			'customElements.define("x-item", XItem);' +
			'customElements.define("x-wrapper", XWrapper);' +
			'const wrapper = document.createElement("x-wrapper");' +
			'const item = document.createElement("x-item");' +
			'wrapper.appendChild(item);' +
			'document.body.appendChild(wrapper);' +
			'const slot = item.parentNode;' +
			'slot.removeChild(item);' +
			'slot.appendChild(item);' +
			'document.getElementById("out").textContent = JSON.stringify({ events });' +
			'</script></body></html>';

		const result = runBridgeHtml('ce-strict-alternation', html);
		assert.deepEqual(result.events, ['connect', 'disconnect', 'connect']);
	});

	test('calling removeChild on a custom element that was never connected runs disconnectedCallback 0 times', () => {
		const html =
			'<!doctype html><html><head></head><body><div id="out"></div><script>' +
			'let connected = 0;' +
			'let disconnected = 0;' +
			'class XDetached extends HTMLElement {' +
			'  connectedCallback() { connected++; }' +
			'  disconnectedCallback() { disconnected++; }' +
			'}' +
			'customElements.define("x-detached", XDetached);' +
			'const container = document.createElement("div");' +
			'const el = document.createElement("x-detached");' +
			'container.appendChild(el);' +
			'container.removeChild(el);' +
			'document.getElementById("out").textContent = JSON.stringify({' +
			'  connected,' +
			'  disconnected,' +
			'});' +
			'</script></body></html>';

		const result = runBridgeHtml('ce-never-connected', html);
		assert.equal(result.connected, 0);
		assert.equal(result.disconnected, 0);
	});
});
