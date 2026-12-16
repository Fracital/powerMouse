import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	installWorkerDomGlobals,
	ScopedStyleEngine,
	VdomWorkerRuntime,
	VirtualDocument,
	VirtualEvent,
} from '../../dist/vdom.mjs';

function makeBridge(opts = {}) {
	const doc = new VirtualDocument({
		url: opts.url ?? 'https://www.youtube.com/',
	});
	doc.parseHTML('<!doctype html><html><head></head><body></body></html>');
	const target = {};
	const handle = installWorkerDomGlobals(target, {
		doc,
		styleEngine: new ScopedStyleEngine('yt-compat-test'),
		innerWidth: opts.viewportWidth ?? 1280,
		innerHeight: opts.viewportHeight ?? 720,
		...opts,
	});
	return { doc, target, handle };
}

describe('YouTube & interactive DOM compatibility (Worker/Shadow mode)', () => {
	it('insertBefore treats undefined referenceNode as null (ShadyDOM _renderSelf)', () => {
		const doc = new VirtualDocument({ url: 'https://www.youtube.com/' });
		const parent = doc.createElement('button');
		const first = doc.createElement('span');
		const second = doc.createElement('span');

		parent.insertBefore(first, undefined);
		parent.insertBefore(second);

		assert.equal(parent.childNodes.length, 2);
		assert.equal(parent.firstChild, first);
		assert.equal(parent.lastChild, second);
		assert.equal(second.nextSibling, null);

		const frag = doc.createDocumentFragment();
		const third = doc.createElement('b');
		frag.appendChild(third);
		parent.insertBefore(frag, undefined);
		assert.equal(parent.lastChild, third);
		assert.equal(third.nextSibling, null);
	});

	it('compiles and invokes inline HTML on* attributes and IDL on* handlers in guest compartment', () => {
		const origGetBuiltin = process.getBuiltinModule;
		process.getBuiltinModule = () => undefined;
		let runtime;
		try {
			let evalResult = null;
			runtime = new VdomWorkerRuntime(
				(msg) => {
					if (msg && typeof msg === 'object' && msg.requestId === 'inline-1') {
						evalResult = msg;
					}
				},
				{ useWireProtocol: false },
			);
			runtime.handleMessage({
				type: 'INIT',
				tabId: 'inline-test',
				url: 'https://krunk.io/',
				origin: 'https://krunk.io',
				html: `<!doctype html><html><body>
					<button id="playBtn" onclick="window.__hits.push(this.id + ':' + event.type); return false;">CLICK TO PLAY</button>
					<div id="box" onmousedown="window.__hits.push('down:' + this.id)"></div>
					<script>
						window.__hits = [];
						var btn = document.getElementById('playBtn');
						var ev = new Event('click', { bubbles: true, cancelable: true });
						var notCanceled = btn.dispatchEvent(ev);
						window.__notCanceled = notCanceled;
						window.__hasOnclick = typeof btn.onclick === 'function';

						// Updating onclick attribute invalidates cached handler
						btn.setAttribute('onclick', 'window.__hits.push("updated")');
						btn.dispatchEvent(new Event('click', { bubbles: true }));

						// Removing onclick attribute clears handler
						btn.removeAttribute('onclick');
						btn.dispatchEvent(new Event('click', { bubbles: true }));

						// IDL property setter overrides and fires
						var box = document.getElementById('box');
						box.dispatchEvent(new Event('mousedown', { bubbles: true }));
						box.onclick = function(e) { window.__hits.push('idl:' + e.type); };
						box.dispatchEvent(new Event('click', { bubbles: true }));
					</script>
				</body></html>`,
			});
			runtime.handleMessage({
				type: 'EVAL',
				requestId: 'inline-1',
				code: 'JSON.stringify({ hits: window.__hits, notCanceled: window.__notCanceled, hasOnclick: window.__hasOnclick })',
			});

			assert.ok(evalResult && evalResult.ok, 'eval should succeed');
			const data = JSON.parse(evalResult.value);
			assert.equal(data.hasOnclick, true);
			assert.equal(data.notCanceled, false);
			assert.deepEqual(data.hits, [
				'playBtn:click',
				'updated',
				'down:box',
				'idl:click',
			]);
		} finally {
			process.getBuiltinModule = origGetBuiltin;
			runtime?.dispose();
		}
	});

	it('exposes IntersectionObserverEntry and ResizeObserverEntry with spec prototype getters', () => {
		const { target, handle } = makeBridge();
		try {
			assert.equal(typeof target.IntersectionObserver, 'function');
			assert.equal(typeof target.IntersectionObserverEntry, 'function');
			assert.equal(
				'intersectionRatio' in target.IntersectionObserverEntry.prototype,
				true,
			);
			assert.equal(
				'isIntersecting' in target.IntersectionObserverEntry.prototype,
				true,
			);
			assert.equal(typeof target.ResizeObserver, 'function');
			assert.equal(typeof target.ResizeObserverEntry, 'function');
			assert.equal('contentRect' in target.ResizeObserverEntry.prototype, true);
		} finally {
			handle.dispose();
		}
	});

	it('re-notifies ResizeObserver and IntersectionObserver when LAYOUT_SYNC updates element geometry', async () => {
		const { doc, target, handle } = makeBridge({
			viewportWidth: 1280,
			viewportHeight: 720,
		});
		try {
			let currentWidth = 0;
			let currentHeight = 0;
			const grid = doc.createElement('ytd-rich-grid-renderer');
			doc.body.appendChild(grid);

			doc.setGeometryReader((nodeId) => {
				if (nodeId === grid.nodeId && currentWidth > 0) {
					return {
						x: 72,
						y: 56,
						width: currentWidth,
						height: currentHeight,
						top: 56,
						left: 72,
						right: 72 + currentWidth,
						bottom: 56 + currentHeight,
						offsetWidth: currentWidth,
						offsetHeight: currentHeight,
						clientWidth: currentWidth,
						clientHeight: currentHeight,
						offsetTop: 56,
						offsetLeft: 72,
						scrollWidth: currentWidth,
						scrollHeight: currentHeight,
					};
				}
				return null;
			});

			const resizeWidths = [];
			const ro = new target.ResizeObserver((entries) => {
				for (const e of entries) {
					assert.equal(e instanceof target.ResizeObserverEntry, true);
					resizeWidths.push(e.contentRect.width);
				}
			});
			ro.observe(grid);

			const ioRatios = [];
			const io = new target.IntersectionObserver((entries) => {
				for (const e of entries) {
					assert.equal(e instanceof target.IntersectionObserverEntry, true);
					ioRatios.push(e.intersectionRatio);
				}
			});
			io.observe(grid);

			// Initial microtask sees 0x0 before layout sync
			await new Promise((r) => setTimeout(r, 20));
			assert.deepEqual(resizeWidths, [0]);

			// Simulate ViewportHost LAYOUT_SYNC painting ytd-rich-grid-renderer at 1208x700
			currentWidth = 1208;
			currentHeight = 700;
			handle.setViewport(1280, 720);
			await new Promise((r) => setTimeout(r, 30));

			assert.equal(resizeWidths[resizeWidths.length - 1], 1208);
			assert.equal(ioRatios[ioRatios.length - 1] > 0, true);

			ro.disconnect();
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});

	it('provides viewport clientWidth fallback for document.body and documentElement before first LAYOUT_SYNC', () => {
		const { doc, handle } = makeBridge({
			viewportWidth: 1280,
			viewportHeight: 720,
		});
		try {
			assert.equal(doc.documentElement.clientWidth, 1280);
			assert.equal(doc.documentElement.clientHeight, 720);
			assert.equal(doc.body.clientWidth, 1280);
			assert.equal(doc.body.clientHeight, 720);
		} finally {
			handle.dispose();
		}
	});

	it('supports YouTube MediaSource codecs, createObjectURL, and SourceBuffer appendBuffer', async () => {
		const { doc, target, handle } = makeBridge();
		try {
			const MS = target.MediaSource;
			assert.equal(typeof MS, 'function');
			assert.equal(MS.isTypeSupported('video/mp4; codecs="avc1.640028"'), true);
			assert.equal(MS.isTypeSupported('audio/mp4; codecs="mp4a.40.2"'), true);
			assert.equal(MS.isTypeSupported('video/webm; codecs="vp9"'), true);
			assert.equal(MS.isTypeSupported('audio/webm; codecs="opus"'), true);

			const ms = new MS();
			const blobUrl = target.URL.createObjectURL(ms);
			assert.ok(blobUrl.startsWith('blob:'));

			const video = doc.createElement('video');
			doc.body.appendChild(video);
			video.src = blobUrl;

			const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.640028"');
			let updateEndFired = false;
			sb.addEventListener('updateend', () => {
				updateEndFired = true;
			});
			sb.appendBuffer(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]));
			await new Promise((r) => setTimeout(r, 30));
			assert.equal(updateEndFired, true);
			assert.equal(ms.sourceBuffers.length, 1);

			// Verify VirtualEvent dispatch still works cleanly on video
			let playSeen = false;
			video.onplay = () => {
				playSeen = true;
			};
			video.dispatchEvent(new VirtualEvent('play'));
			assert.equal(playSeen, true);
		} finally {
			handle.dispose();
		}
	});
});
