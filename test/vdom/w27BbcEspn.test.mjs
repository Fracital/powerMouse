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
let shadowFrameSrc;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w27-bbc-espn-'));
	const out = path.join(tmpDir, 'vdomWorker.mjs');
	await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/vdom/vdomWorker.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	workerMod = await import(pathToFileURL(out).href);
	shadowFrameSrc = await fs.readFile(
		path.join(REPO_ROOT, 'src/vdom/ShadowFrame.ts'),
		'utf8',
	);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

function createRuntime(url = 'https://www.bbc.com/news', outbound = []) {
	const rt = new workerMod.VdomWorkerRuntime((msg) => outbound.push(msg), {
		useWireProtocol: false,
		useWireFetch: false,
		fetchResource: async () => '',
	});
	rt.handleMessage({
		type: 'INIT',
		tabId: 'w27-test',
		url,
		viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
	});
	rt.handleMessage({
		type: 'LOAD_HTML',
		url,
		html: '<!doctype html><html><head></head><body><div id="root"></div></body></html>',
	});
	return rt;
}

describe('w27 BBC News + ESPN fixes', () => {
	test('adopts nodes across same-origin iframe contentDocument and contentWindow.document without Cross-document error', () => {
		const rt = createRuntime('https://www.bbc.com/news');
		try {
			const g = rt.realm.globalThis;
			const iframe = g.document.createElement('iframe');
			g.document.body.appendChild(iframe);

			// 1. Append a node created in main document into same-origin iframe.contentDocument.body
			const fromMain = g.document.createElement('div');
			fromMain.id = 'adopted-into-iframe';
			assert.doesNotThrow(() => {
				iframe.contentDocument.body.appendChild(fromMain);
			});
			assert.equal(
				iframe.contentDocument.getElementById('adopted-into-iframe'),
				fromMain,
			);

			// 2. Append a node created via iframe.contentWindow.document into main document.body
			const iframe2 = g.document.createElement('iframe');
			g.document.body.appendChild(iframe2);
			const fromIframe = iframe2.contentWindow.document.createElement('span');
			fromIframe.id = 'adopted-into-main';
			assert.doesNotThrow(() => {
				g.document.body.appendChild(fromIframe);
			});
			assert.equal(g.document.getElementById('adopted-into-main'), fromIframe);

			// 3. Cross-origin iframe isolation must remain intact
			const crossIframe = g.document.createElement('iframe');
			crossIframe.src = 'https://ads.example.net/frame.html';
			g.document.body.appendChild(crossIframe);
			assert.equal(crossIframe.contentDocument, null);
			assert.throws(() => {
				void crossIframe.contentWindow.document;
			}, /SecurityError|cross-origin|Blocked/i);
		} finally {
			rt.dispose?.();
		}
	});

	test('adopts nodes across same-origin window.open() popup document', () => {
		const rt = createRuntime('https://www.bbc.com/news');
		try {
			const g = rt.realm.globalThis;
			const popup = g.open('https://www.bbc.com/popup', 'bbcPopup');
			assert.ok(popup && popup.document);
			const el = popup.document.createElement('p');
			el.id = 'from-popup';
			assert.doesNotThrow(() => {
				g.document.body.appendChild(el);
			});
			assert.equal(g.document.getElementById('from-popup'), el);
		} finally {
			rt.dispose?.();
		}
	});

	test('window.postMessage preserves transferred MessagePort in event.ports (3-arg and options-bag forms)', async () => {
		const rt = createRuntime('https://www.espn.com/');
		try {
			const g = rt.realm.globalThis;
			const received = [];
			g.addEventListener('message', (ev) => {
				received.push({ data: ev.data, ports: ev.ports });
				if (ev.ports && ev.ports[0]) {
					ev.ports[0].postMessage(['ok', ev.data]);
				}
			});

			// 3-arg form: window.postMessage(data, targetOrigin, [port2])
			const ch1 = new g.MessageChannel();
			const replies1 = [];
			ch1.port1.onmessage = (ev) => replies1.push(ev.data);
			g.postMessage([1, 'bg-url', 'tok', 0], '*', [ch1.port2]);

			// Options-bag form: window.postMessage(data, { targetOrigin, transfer: [port2] })
			const ch2 = new g.MessageChannel();
			const replies2 = [];
			ch2.port1.onmessage = (ev) => replies2.push(ev.data);
			g.postMessage([1, 'bg-url-2', 'tok2', 1, true], {
				targetOrigin: 'https://www.espn.com',
				transfer: [ch2.port2],
			});

			// Mismatched targetOrigin should NOT deliver
			const ch3 = new g.MessageChannel();
			g.postMessage(['blocked'], 'https://evil.example', [ch3.port2]);

			// Wait for MessagePort microtasks/timers
			await new Promise((r) => setTimeout(r, 30));

			assert.equal(received.length, 2);
			assert.equal(received[0].ports.length, 1);
			assert.equal(typeof received[0].ports[0].postMessage, 'function');
			assert.equal(received[1].ports.length, 1);
			assert.deepEqual(replies1, [['ok', [1, 'bg-url', 'tok', 0]]]);
			assert.deepEqual(replies2, [['ok', [1, 'bg-url-2', 'tok2', 1, true]]]);
		} finally {
			rt.dispose?.();
		}
	});

	test('VdomWorkerRuntime emits both kind and type for OBSERVE_LAYOUT / UNOBSERVE_LAYOUT and ShadowFrame handles both for child viewports', () => {
		const outbound = [];
		const rt = createRuntime(
			'https://buy-us.piano.io/checkout/offer/show',
			outbound,
		);
		try {
			const g = rt.realm.globalThis;
			const target = g.document.getElementById('root');
			const ro = new g.ResizeObserver(() => {});
			ro.observe(target);
			ro.unobserve(target);

			const obsMsg = outbound.find(
				(m) =>
					m &&
					(m.kind === 'OBSERVE_LAYOUT' || m.type === 'OBSERVE_LAYOUT') &&
					m.nodeId === target.nodeId,
			);
			const unobsMsg = outbound.find(
				(m) =>
					m &&
					(m.kind === 'UNOBSERVE_LAYOUT' || m.type === 'UNOBSERVE_LAYOUT') &&
					m.nodeId === target.nodeId,
			);
			assert.ok(obsMsg, 'expected OBSERVE_LAYOUT outbound message');
			assert.equal(obsMsg.kind, 'OBSERVE_LAYOUT');
			assert.equal(obsMsg.type, 'OBSERVE_LAYOUT');
			assert.ok(unobsMsg, 'expected UNOBSERVE_LAYOUT outbound message');
			assert.equal(unobsMsg.kind, 'UNOBSERVE_LAYOUT');
			assert.equal(unobsMsg.type, 'UNOBSERVE_LAYOUT');
		} finally {
			rt.dispose?.();
		}

		// Verify ShadowFrame child viewport handler matches both .kind and .type
		assert.match(
			shadowFrameSrc,
			/decoded\.payload\?\.kind === 'OBSERVE_LAYOUT'\s*\|\|\s*decoded\.payload\?\.type === 'OBSERVE_LAYOUT'/,
		);
		assert.match(
			shadowFrameSrc,
			/decoded\.payload\?\.kind === 'UNOBSERVE_LAYOUT'\s*\|\|\s*decoded\.payload\?\.type === 'UNOBSERVE_LAYOUT'/,
		);
	});
});
