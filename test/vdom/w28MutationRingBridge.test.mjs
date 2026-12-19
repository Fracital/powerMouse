import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}w28-mutation-ring-bridge-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';
			export { LayoutGeometryCache } from './src/vdom/MutationRing.ts';
			export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	VirtualDocument,
	ScopedStyleEngine,
	LayoutGeometryCache,
	installWorkerDomGlobals,
} = await import(pathToFileURL(bundlePath).href);

function createBridge(extraOptions = {}) {
	const doc = new VirtualDocument({
		url: extraOptions.url ?? 'https://example.test/page',
	});
	doc.parseHTML('<!doctype html><html><head></head><body></body></html>');
	const target = {};
	const handle = installWorkerDomGlobals(target, {
		doc,
		styleEngine: new ScopedStyleEngine(),
		url: extraOptions.url ?? 'https://example.test/page',
		origin: extraOptions.origin ?? 'https://example.test',
		...extraOptions,
	});
	return { doc, target, handle };
}

describe('Wave 28: LayoutGeometryCache native capacity + overflow', () => {
	test('default maxNodes is 16384 and SAB reader shares nodeId >= 4096 natively', () => {
		const sabCache = new LayoutGeometryCache({ useSharedArrayBuffer: true });
		assert.equal(sabCache.isShared, true);
		assert.equal(sabCache.maxNodes, 16384);

		const reader = new LayoutGeometryCache({ buffer: sabCache.buffer });
		assert.equal(reader.maxNodes, 16384);

		const geom = {
			x: 10,
			y: 20,
			width: 341,
			height: 606,
			scrollTop: 5,
			scrollLeft: 0,
		};
		assert.equal(sabCache.writeGeometry(5000, geom), true);
		assert.deepEqual(reader.readGeometry(5000), geom);

		assert.equal(sabCache.writeGeometry(16383, geom), true);
		assert.deepEqual(reader.readGeometry(16383), geom);

		sabCache.clearGeometry(5000);
		assert.equal(reader.readGeometry(5000), null);
	});

	test('overflow stores, reads, evicts FIFO, and clears past maxNodes', () => {
		const cache = new LayoutGeometryCache({
			maxNodes: 64,
			maxOverflowEntries: 2,
			useSharedArrayBuffer: false,
		});
		const g1 = {
			x: 1,
			y: 2,
			width: 10,
			height: 20,
			scrollTop: 0,
			scrollLeft: 0,
		};
		const g2 = {
			x: 3,
			y: 4,
			width: 30,
			height: 40,
			scrollTop: 0,
			scrollLeft: 0,
		};
		const g3 = {
			x: 5,
			y: 6,
			width: 50,
			height: 60,
			scrollTop: 0,
			scrollLeft: 0,
		};

		assert.equal(cache.writeGeometry(100, g1), true);
		assert.equal(cache.writeGeometry(200, g2), true);
		assert.deepEqual(cache.readGeometry(100), g1);
		assert.deepEqual(cache.readGeometry(200), g2);

		// Writing a 3rd overflow entry evicts the oldest (100)
		assert.equal(cache.writeGeometry(300, g3), true);
		assert.equal(cache.readGeometry(100), null);
		assert.deepEqual(cache.readGeometry(200), g2);
		assert.deepEqual(cache.readGeometry(300), g3);

		// Negative or non-integer nodeIds are rejected
		assert.equal(cache.writeGeometry(-1, g1), false);
		assert.equal(cache.writeGeometry(1.5, g1), false);
		assert.equal(cache.readGeometry(-1), null);

		cache.clearGeometry(200);
		assert.equal(cache.readGeometry(200), null);
		assert.deepEqual(cache.readGeometry(300), g3);

		cache.writeGeometry(5, g1);
		cache.clearOverflow();
		assert.equal(cache.readGeometry(300), null);
		assert.deepEqual(cache.readGeometry(5), g1);

		cache.clearAll();
		assert.equal(cache.readGeometry(5), null);
	});

	test('WorkerDomBridge dispose clears non-shared cache and shared overflow', () => {
		const nonShared = new LayoutGeometryCache({
			maxNodes: 64,
			useSharedArrayBuffer: false,
		});
		const b1 = createBridge({ geometryCache: nonShared });
		const g = {
			x: 0,
			y: 0,
			width: 100,
			height: 50,
			scrollTop: 0,
			scrollLeft: 0,
		};
		nonShared.writeGeometry(10, g);
		nonShared.writeGeometry(100, g);
		b1.handle.dispose();
		assert.equal(nonShared.readGeometry(10), null);
		assert.equal(nonShared.readGeometry(100), null);

		const shared = new LayoutGeometryCache({
			maxNodes: 64,
			useSharedArrayBuffer: true,
		});
		const b2 = createBridge({ geometryCache: shared });
		shared.writeGeometry(10, g);
		shared.writeGeometry(100, g);
		b2.handle.dispose();
		// Local overflow cleared; shared SAB slot preserved for cross-thread peers
		assert.equal(shared.readGeometry(100), null);
		assert.deepEqual(shared.readGeometry(10), g);
	});
});

describe('Wave 28: WorkerDomBridge postMessage transfer preservation', () => {
	test('window.postMessage preserves transferred MessagePorts via 3rd arg and options.transfer', async () => {
		const { target, handle } = createBridge();
		try {
			const received = [];
			target.addEventListener('message', (ev) => {
				received.push({ data: ev.data, ports: ev.ports });
			});

			const ch1 = new target.MessageChannel();
			const buf = new ArrayBuffer(8);
			target.postMessage({ step: 1 }, '*', [ch1.port2, buf]);

			const ch2 = new target.MessageChannel();
			target.postMessage(
				{ step: 2 },
				{ targetOrigin: '/', transfer: [ch2.port2] },
			);

			await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));

			assert.equal(received.length, 2);
			assert.deepEqual(received[0].data, { step: 1 });
			assert.equal(received[0].ports.length, 1);
			assert.equal(received[0].ports[0], ch1.port2);
			assert.equal(typeof received[0].ports[0].postMessage, 'function');

			assert.deepEqual(received[1].data, { step: 2 });
			assert.equal(received[1].ports.length, 1);
			assert.equal(received[1].ports[0], ch2.port2);
		} finally {
			handle.dispose();
		}
	});

	test('onPostMessage, opener.postMessage, and popup.postMessage preserve transfer lists', async () => {
		const postCalls = [];
		const openerCalls = [];
		const popupCalls = [];

		const { target, handle } = createBridge({
			hasOpener: true,
			onPostMessage: (data, targetOrigin, transfer) => {
				postCalls.push({ data, targetOrigin, transfer });
			},
			onOpenerPostMessage: (data, targetOrigin, transfer) => {
				openerCalls.push({ data, targetOrigin, transfer });
			},
			onPopupPostMessage: (popupId, data, targetOrigin, transfer) => {
				popupCalls.push({ popupId, data, targetOrigin, transfer });
			},
		});
		try {
			const ch = new target.MessageChannel();
			target.postMessage('to-self', '*', [ch.port1]);
			assert.equal(postCalls.length, 1);
			assert.equal(postCalls[0].transfer.length, 1);
			assert.equal(postCalls[0].transfer[0], ch.port1);

			target.opener.postMessage('to-opener', {
				targetOrigin: '*',
				transfer: [ch.port2],
			});
			assert.equal(openerCalls.length, 1);
			assert.equal(openerCalls[0].transfer.length, 1);
			assert.equal(openerCalls[0].transfer[0], ch.port2);

			const popup = target.open('about:blank', '_blank');
			popup.postMessage('to-popup', '*', [ch.port1]);
			assert.equal(popupCalls.length, 1);
			assert.equal(popupCalls[0].transfer.length, 1);
			assert.equal(popupCalls[0].transfer[0], ch.port1);
		} finally {
			handle.dispose();
		}
	});

	test('local same-origin popup.postMessage delivers event.ports', async () => {
		const { target, handle } = createBridge();
		try {
			const popup = target.open('about:blank', '_blank');
			const received = [];
			popup.addEventListener('message', (ev) => {
				received.push({ data: ev.data, ports: ev.ports });
			});

			const ch = new target.MessageChannel();
			popup.postMessage(
				{ ping: true },
				{ targetOrigin: '*', transfer: [ch.port2] },
			);

			await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));
			assert.equal(received.length, 1);
			assert.deepEqual(received[0].data, { ping: true });
			assert.equal(received[0].ports.length, 1);
			assert.equal(received[0].ports[0], ch.port2);
		} finally {
			handle.dispose();
		}
	});
});

describe('Wave 28: WorkerDomBridge _inertParentDoc direct same-origin adoption', () => {
	test('same-origin iframe sets _inertParentDoc and allows node adoption; cross-origin remains isolated', () => {
		const { doc, handle } = createBridge();
		try {
			const sameIframe = doc.createElement('iframe');
			sameIframe.setAttribute('src', 'about:blank');
			doc.body.appendChild(sameIframe);

			const childDoc = sameIframe.contentDocument;
			assert.ok(childDoc);
			assert.equal(childDoc._inertParentDoc, doc);

			const childNode = childDoc.createElement('span');
			childNode.textContent = 'adopted-from-iframe';
			assert.doesNotThrow(() => {
				doc.body.appendChild(childNode);
			});
			assert.equal(childNode.parentNode, doc.body);

			const xOriginIframe = doc.createElement('iframe');
			xOriginIframe.setAttribute('src', 'https://other.example/frame');
			doc.body.appendChild(xOriginIframe);

			assert.equal(xOriginIframe.contentDocument, null);
			assert.throws(() => {
				void xOriginIframe.contentWindow.document;
			});
		} finally {
			handle.dispose();
		}
	});

	test('same-origin window.open popup sets _inertParentDoc and clears it on cross-origin navigation', () => {
		const { doc, target, handle } = createBridge();
		try {
			const popup = target.open('about:blank', '_blank');
			assert.ok(popup);
			const popupDoc = popup.document;
			assert.equal(popupDoc._inertParentDoc, doc);

			const popupEl = popupDoc.createElement('div');
			assert.doesNotThrow(() => {
				doc.body.appendChild(popupEl);
			});
			assert.equal(popupEl.parentNode, doc.body);

			// Navigate popup cross-origin: isolation restored & _inertParentDoc cleared
			popup.location.href = 'https://other.example/popup';
			assert.equal(popupDoc._inertParentDoc, null);
			assert.throws(() => {
				void popup.document;
			});
		} finally {
			handle.dispose();
		}
	});
});

describe('Wave 28: DOM collection .item() / .namedItem() parity (Guardian abg_lite.js)', () => {
	test('childNodes, children, querySelectorAll, getElementsBy*, and document collections expose .item()', () => {
		const { doc, target, handle } = createBridge();
		const second = createBridge({ url: 'https://second.test/' });
		try {
			doc.body.innerHTML =
				'<div id="wrap" class="box"><a id="lnk" href="/a">A</a><form id="frm"><input name="q"></form><img id="pic" src="x.png"><script id="sc"></script></div>';
			const wrap = doc.getElementById('wrap');
			const exposedDoc = target.document;

			assert.equal(Array.isArray(wrap.childNodes), true);
			assert.equal(wrap.childNodes.item(0).id, 'lnk');
			assert.equal(wrap.childNodes.item(99), null);
			assert.equal(wrap.childNodes.item(-1), null);

			assert.equal(wrap.children.item(1).id, 'frm');
			assert.equal(wrap.children.namedItem('pic').id, 'pic');
			assert.equal(doc.children.item(0), doc.documentElement);

			const frag = doc.createDocumentFragment();
			const fragChild = doc.createElement('p');
			fragChild.id = 'fp';
			frag.appendChild(fragChild);
			assert.equal(frag.children.item(0), fragChild);
			assert.equal(frag.children.namedItem('fp'), fragChild);
			assert.equal(frag.querySelectorAll('p').item(0), fragChild);

			assert.equal(exposedDoc.querySelectorAll('.box a').item(0).id, 'lnk');
			assert.equal(wrap.querySelectorAll('a').item(0).id, 'lnk');
			assert.equal(exposedDoc.getElementsByTagName('img').item(0).id, 'pic');
			assert.equal(
				exposedDoc.getElementsByTagName('img').namedItem('pic').id,
				'pic',
			);
			assert.equal(wrap.getElementsByTagName('form').item(0).id, 'frm');
			assert.equal(exposedDoc.getElementsByClassName('box').item(0), wrap);
			assert.equal(
				exposedDoc.getElementsByClassName('box').namedItem('wrap'),
				wrap,
			);

			assert.equal(exposedDoc.scripts.item(0).id, 'sc');
			assert.equal(exposedDoc.forms.item(0).id, 'frm');
			assert.equal(exposedDoc.images.item(0).id, 'pic');
			assert.equal(exposedDoc.links.item(0).id, 'lnk');
			assert.equal(exposedDoc.links.namedItem('lnk').id, 'lnk');
			assert.equal(
				exposedDoc.getElementsByName('q').item(0).localName,
				'input',
			);

			assert.equal(wrap.classList.item(0), 'box');
			assert.ok(wrap.attributes.item(0));
		} finally {
			second.handle.dispose();
			handle.dispose();
		}
	});
});
