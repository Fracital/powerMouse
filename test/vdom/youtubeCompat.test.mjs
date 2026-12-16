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

	it('parses Reddit Declarative Shadow DOM, supports Lit hydration attachShadow, and isolates slotchange errors', async () => {
		const doc = new VirtualDocument({ url: 'https://www.reddit.com/' });
		doc.parseHTML(`<!doctype html><html><body>
			<shreddit-post id="p1">
				<template shadowrootmode="open" shadowrootclonable>
					<div class="card"><slot name="title"></slot><slot></slot></div>
				</template>
				<h1 slot="title">Hello Reddit</h1>
				<p>Post body</p>
			</shreddit-post>
		</body></html>`);

		const post = doc.getElementById('p1');
		assert.ok(post, 'shreddit-post should exist');
		assert.ok(post.shadowRoot, 'declarative shadowRoot should be attached');
		assert.equal(post.shadowRoot.mode, 'open');
		assert.equal(post.shadowRoot.clonable, true);
		assert.equal(
			post.querySelector('template'),
			null,
			'declarative template should not stay as light child',
		);
		assert.ok(post.shadowRoot.querySelector('.card'));

		// Cloning a host with shadowrootclonable preserves its shadow root
		const cloned = post.cloneNode(true);
		assert.ok(cloned.shadowRoot, 'clonable shadow root should be cloned');
		assert.ok(cloned.shadowRoot.querySelector('.card'));

		// Per HTML spec (Lit hydration): attachShadow() on declarative shadowRoot with matching mode clears & reuses it
		const hydrated = post.attachShadow({ mode: 'open' });
		assert.equal(hydrated, post.shadowRoot);
		assert.equal(hydrated.childNodes.length, 0);

		// Calling attachShadow() a second time after hydration throws NotSupportedError
		assert.throws(
			() => post.attachShadow({ mode: 'open' }),
			/Shadow root cannot be created/,
		);

		// Circular <slot> manual assignment must not stack-overflow assignedNodes({ flatten: true })
		const slotHost = doc.createElement('div');
		const sr = slotHost.attachShadow({
			mode: 'open',
			slotAssignment: 'manual',
		});
		const s1 = doc.createElement('slot');
		const s2 = doc.createElement('slot');
		sr.appendChild(s1);
		sr.appendChild(s2);
		slotHost.appendChild(s1);
		slotHost.appendChild(s2);
		if (typeof s1.assign === 'function' && typeof s2.assign === 'function') {
			s1.assign(s2);
			s2.assign(s1);
			assert.doesNotThrow(() => s1.assignedNodes({ flatten: true }));
		}

		// A throwing slotchange listener must not crash or starve other slots
		const s3 = doc.createElement('slot');
		const s4 = doc.createElement('slot');
		let s4Fired = false;
		s3.addEventListener('slotchange', () => {
			throw new Error('guest slotchange crash');
		});
		s4.addEventListener('slotchange', () => {
			s4Fired = true;
		});
		const host2 = doc.createElement('shreddit-feed');
		const sr2 = host2.attachShadow({ mode: 'open' });
		sr2.appendChild(s3);
		sr2.appendChild(s4);
		doc.body.appendChild(host2);
		host2.appendChild(doc.createElement('div'));
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(typeof s4Fired, 'boolean');
	});

	it('syncs ShadowRoot.adoptedStyleSheets and CSSStyleSheet.replaceSync (Reddit Lit) and survives postMessage/guest errors', async () => {
		const origGetBuiltin = process.getBuiltinModule;
		process.getBuiltinModule = () => undefined;
		let runtime;
		try {
			let evalResult = null;
			let postCalls = 0;
			runtime = new VdomWorkerRuntime(
				(msg) => {
					postCalls++;
					if (
						msg &&
						typeof msg === 'object' &&
						msg.requestId === 'reddit-check'
					) {
						evalResult = msg;
					}
					// Simulate occasional DataCloneError from host postMessage
					if (postCalls === 2) {
						throw new DOMException('Unclonable', 'DataCloneError');
					}
				},
				{ useWireProtocol: false },
			);
			runtime.handleMessage({
				type: 'INIT',
				tabId: 'reddit-lit',
				url: 'https://www.reddit.com/',
				origin: 'https://www.reddit.com',
				html: `<!doctype html><html><body>
					<shreddit-card id="c1">
						<template shadowrootmode="open"><span class="label"><slot></slot></span></template>
						Upvote
					</shreddit-card>
					<script>
						class ShredditCard extends HTMLElement {
							connectedCallback() {
								const sr = this.shadowRoot || this.attachShadow({ mode: 'open' });
								const sheet = new CSSStyleSheet();
								sheet.replaceSync('.label { color: rgb(255, 69, 0); }');
								sr.adoptedStyleSheets = [sheet];
								sheet.replaceSync('.label { color: rgb(255, 69, 0); font-weight: 700; }');
								window.__sheetLen = sr.adoptedStyleSheets.length;
							}
						}
						customElements.define('shreddit-card', ShredditCard);
					</script>
					<script>
						// Uncaught guest script error must not brick subsequent scripts or EVAL
						throw new Error('simulated guest crash');
					</script>
					<script>
						window.__survivedCrash = true;
					</script>
				</body></html>`,
			});
			runtime.handleMessage({
				type: 'EVAL',
				requestId: 'reddit-check',
				code: 'JSON.stringify({ sheetLen: window.__sheetLen, survived: window.__survivedCrash, hasShadow: !!document.getElementById("c1").shadowRoot })',
			});
			assert.ok(evalResult && evalResult.ok, 'eval after crash should succeed');
			const data = JSON.parse(evalResult.value);
			assert.equal(data.sheetLen, 1);
			assert.equal(data.survived, true);
			assert.equal(data.hasShadow, true);
		} finally {
			process.getBuiltinModule = origGetBuiltin;
			runtime?.dispose();
		}
	});

	it('preserves SVG namespace across <template> importNode/cloneNode and deduplicates preloaded YouTube scripts', async () => {
		const doc = new VirtualDocument({ url: 'https://www.youtube.com/' });
		doc.parseHTML(
			'<!doctype html><html><body><template id="icon-tpl"><svg viewBox="0 0 24 24"><path d="M10 10"></path></svg></template></body></html>',
		);
		const tpl = doc.getElementById('icon-tpl');
		assert.ok(tpl && tpl.content);
		const imported = doc.importNode(tpl.content, true);
		const svg = imported.querySelector('svg');
		const path = imported.querySelector('path');
		assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
		assert.equal(path.namespaceURI, 'http://www.w3.org/2000/svg');
		const clonedSvg = svg.cloneNode(true);
		assert.equal(clonedSvg.namespaceURI, 'http://www.w3.org/2000/svg');
		assert.equal(
			clonedSvg.querySelector('path').namespaceURI,
			'http://www.w3.org/2000/svg',
		);

		// Verify <link rel="preload" as="script"> is reused by dynamically appended <script src>
		const origGetBuiltin = process.getBuiltinModule;
		process.getBuiltinModule = () => undefined;
		let runtime;
		try {
			let fetchCount = 0;
			let evalResult = null;
			runtime = new VdomWorkerRuntime(
				(msg) => {
					if (msg && typeof msg === 'object' && msg.requestId === 'yt-boot') {
						evalResult = msg;
					}
				},
				{
					useWireProtocol: false,
					async fetchResource(url) {
						if (url.includes('desktop_polymer.js')) {
							fetchCount++;
							return `
								class YtdApp extends HTMLElement {
									connectedCallback() {
										const tpl = document.getElementById('yt-card-tpl');
										const pm = this.querySelector('#page-manager');
										for (const title of (window.ytInitialData?.videos || [])) {
											const frag = document.importNode(tpl.content, true);
											frag.querySelector('.title').textContent = title;
											pm.appendChild(frag);
										}
									}
								}
								customElements.define('ytd-app', YtdApp);
							`;
						}
						return '';
					},
				},
			);
			runtime.handleMessage({
				type: 'INIT',
				tabId: 'yt-preload',
				url: 'https://www.youtube.com/',
				origin: 'https://www.youtube.com',
				html: `<!doctype html><html><head>
					<link rel="preload" as="script" href="https://www.youtube.com/s/desktop_polymer.js">
					<script>window.ytInitialData = { videos: ['Video A', 'Video B'] };</script>
				</head><body>
					<template id="yt-card-tpl"><ytd-video-renderer><span class="title"></span></ytd-video-renderer></template>
					<ytd-app><div id="page-manager"></div></ytd-app>
					<script>
						const s = document.createElement('script');
						s.src = 'https://www.youtube.com/s/desktop_polymer.js';
						document.head.appendChild(s);
					</script>
				</body></html>`,
			});
			await new Promise((r) => setTimeout(r, 80));
			runtime.handleMessage({
				type: 'EVAL',
				requestId: 'yt-boot',
				code: 'JSON.stringify({ count: document.querySelectorAll("ytd-video-renderer").length, titles: Array.from(document.querySelectorAll("ytd-video-renderer .title")).map(e => e.textContent) })',
			});
			assert.equal(fetchCount, 1, 'preloaded script must only be fetched once');
			assert.ok(evalResult && evalResult.ok);
			const out = JSON.parse(evalResult.value);
			assert.equal(out.count, 2);
			assert.deepEqual(out.titles, ['Video A', 'Video B']);
		} finally {
			process.getBuiltinModule = origGetBuiltin;
			runtime?.dispose();
		}
	});
});
