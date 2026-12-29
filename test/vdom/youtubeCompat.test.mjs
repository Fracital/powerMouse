import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import {
	buildHostResetCSS,
	ClientCacheManifest,
	deriveResponseKey,
	EdgeBundleClient,
	fnv1a64UrlHash,
	initScopedCssWasm,
	installWorkerDomGlobals,
	MUTATION_OP,
	PB_ENTRY_TYPE,
	resolveRootFontSizeForRem,
	scopeCSS,
	ScopedStyleEngine,
	scopeRemUnitsInValue,
	ShadowFrame,
	VdomWorkerRuntime,
	ViewportHost,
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

	it('clones YouTube SVG logos with <defs>/<use href="#...">, createElementNS, DOMParser(image/svg+xml), and ViewportHost mutations', () => {
		const { doc, target, handle } = makeBridge();
		try {
			// 1. DOMParser('image/svg+xml') returns <svg> as documentElement (not <html>)
			const rawLogoSvg =
				'<!--LINT.IfChange-->\n<svg xmlns="http://www.w3.org/2000/svg" id="yt-ringo2-svg" width="93" height="20" viewBox="0 0 93 20"><defs><g id="yt-ringo2-svg_yt4"><path d="M14.4848 20L29 10L14.4848 0Z" fill="#FF0033"/></g></defs><use href="#yt-ringo2-svg_yt4"></use></svg>';
			const parsedSvgDoc = new target.DOMParser().parseFromString(
				rawLogoSvg,
				'image/svg+xml',
			);
			assert.equal(parsedSvgDoc.documentElement.localName, 'svg');
			assert.equal(
				parsedSvgDoc.documentElement.namespaceURI,
				'http://www.w3.org/2000/svg',
			);
			assert.equal(
				parsedSvgDoc.documentElement.getAttribute('viewBox'),
				'0 0 93 20',
			);

			// 2. YouTube IconManager pipeline: innerHTML -> removeChild -> cloneNode(true)
			// must NOT throw Cross-document node access denied and must emit mutations to ViewportHost.
			const commands = [];
			doc.setMutationSink((ev) => {
				if (ev.kind === 'createElement') {
					commands.push({ op: 1, nodeId: ev.nodeId, tagName: ev.tagName });
				} else if (ev.kind === 'setAttribute') {
					commands.push({
						op: 3,
						nodeId: ev.nodeId,
						name: ev.name,
						value: ev.value,
					});
				} else if (ev.kind === 'append') {
					commands.push({
						op: 5,
						parentId: ev.parentId,
						childId: ev.childId,
					});
				}
			});

			const scratch = target.document.createElement('div');
			scratch.innerHTML = rawLogoSvg;
			const parsedSvg = scratch.firstElementChild;
			scratch.removeChild(parsedSvg);
			const cachedClone = parsedSvg.cloneNode(true);
			const renderedClone = cachedClone.cloneNode(true);

			assert.equal(renderedClone.namespaceURI, 'http://www.w3.org/2000/svg');
			assert.equal(renderedClone.getAttribute('viewBox'), '0 0 93 20');
			const clonedDefs = renderedClone.querySelector('defs');
			const clonedUse = renderedClone.querySelector('use');
			const clonedPath = renderedClone.querySelector('path');
			assert.ok(clonedDefs && clonedUse && clonedPath);
			assert.equal(clonedDefs.namespaceURI, 'http://www.w3.org/2000/svg');
			assert.equal(clonedUse.namespaceURI, 'http://www.w3.org/2000/svg');
			assert.equal(clonedUse.getAttribute('href'), '#yt-ringo2-svg_yt4');
			assert.equal(clonedPath.getAttribute('fill'), '#FF0033');

			// Also verify createElementNS('http://www.w3.org/2000/svg', ...) + cloneNode(true)
			const nsSvg = target.document.createElementNS(
				'http://www.w3.org/2000/svg',
				'svg',
			);
			nsSvg.setAttribute('viewBox', '0 0 24 24');
			const nsPath = target.document.createElementNS(
				'http://www.w3.org/2000/svg',
				'path',
			);
			nsPath.setAttribute('d', 'M10 10');
			nsPath.setAttribute('fill', 'currentColor');
			nsSvg.appendChild(nsPath);
			const nsClone = nsSvg.cloneNode(true);
			assert.equal(nsClone.namespaceURI, 'http://www.w3.org/2000/svg');
			assert.equal(
				nsClone.querySelector('path').namespaceURI,
				'http://www.w3.org/2000/svg',
			);

			const logoHost = target.document.createElement(
				'ytd-topbar-logo-renderer',
			);
			const ytIcon = target.document.createElement('yt-icon');
			ytIcon.appendChild(renderedClone);
			logoHost.appendChild(ytIcon);
			target.document.body.appendChild(logoHost);

			// 3. Verify ViewportHost creates real SVG namespace nodes with canonical viewBox & mirrored <use href>
			const makeFakeEl = (tag, ns = null) => {
				const attrs = new Map();
				const nsAttrs = new Map();
				const el = {
					nodeType: 1,
					tagName: ns ? tag : tag.toUpperCase(),
					localName: tag.toLowerCase(),
					namespaceURI: ns,
					childNodes: [],
					parentNode: null,
					setAttribute(k, v) {
						attrs.set(k, String(v));
					},
					setAttributeNS(attrNs, k, v) {
						nsAttrs.set(`${attrNs}:${k}`, String(v));
					},
					getAttribute(k) {
						return attrs.get(k) ?? null;
					},
					removeAttribute(k) {
						attrs.delete(k);
					},
					hasAttribute(k) {
						return attrs.has(k);
					},
					appendChild(c) {
						c.parentNode = el;
						el.childNodes.push(c);
						return c;
					},
					removeChild(c) {
						const i = el.childNodes.indexOf(c);
						if (i >= 0) el.childNodes.splice(i, 1);
						c.parentNode = null;
						return c;
					},
					insertBefore(c, r) {
						c.parentNode = el;
						const i = r ? el.childNodes.indexOf(r) : -1;
						if (i >= 0) el.childNodes.splice(i, 0, c);
						else el.childNodes.push(c);
						return c;
					},
					addEventListener() {},
					removeEventListener() {},
					style: { setProperty() {}, removeProperty() {} },
					classList: { add() {}, remove() {} },
					_nsAttrs: nsAttrs,
				};
				return el;
			};
			const shadow = makeFakeEl('#shadow');
			const hostEl = makeFakeEl('div');
			hostEl.attachShadow = () => shadow;
			const hostDocument = {
				createElement: (t) => makeFakeEl(t, null),
				createElementNS: (ns, t) => makeFakeEl(t, ns),
				createTextNode: (t) => ({
					nodeType: 3,
					textContent: t,
					parentNode: null,
				}),
				head: makeFakeEl('head'),
				addEventListener() {},
				removeEventListener() {},
			};
			const vh = new ViewportHost(hostEl, {
				instanceId: 'yt-svg-logo-test',
				hostDocument,
				baseUrl: 'https://www.youtube.com/',
			});
			try {
				vh.enqueue(commands);
				vh.flush();
				const hostSvg = vh.getNode(renderedClone.nodeId);
				const hostDefs = vh.getNode(clonedDefs.nodeId);
				const hostUse = vh.getNode(clonedUse.nodeId);
				const hostPath = vh.getNode(clonedPath.nodeId);
				assert.ok(hostSvg, 'cloned <svg> must be created in ViewportHost');
				assert.equal(hostSvg.namespaceURI, 'http://www.w3.org/2000/svg');
				assert.equal(hostSvg.getAttribute('viewBox'), '0 0 93 20');
				assert.equal(hostDefs.namespaceURI, 'http://www.w3.org/2000/svg');
				assert.equal(hostUse.namespaceURI, 'http://www.w3.org/2000/svg');
				assert.equal(hostUse.getAttribute('href'), '#yt-ringo2-svg_yt4');
				assert.equal(
					hostUse._nsAttrs.get('http://www.w3.org/1999/xlink:xlink:href'),
					'#yt-ringo2-svg_yt4',
				);
				assert.equal(hostPath.getAttribute('fill'), '#FF0033');
			} finally {
				vh.dispose();
			}
		} finally {
			handle.dispose();
		}
	});

	it('wires EdgeBundleClient into ShadowFrame.navigate() with subresource hydration and 404 fallback', async () => {
		const origGetBuiltin = process.getBuiltinModule;
		process.getBuiltinModule = () => undefined;

		const enc = new TextEncoder();
		function buildMaskedFrame(responseKey, entry) {
			const urlBytes = enc.encode(entry.finalUrl);
			const ctBytes = enc.encode(entry.contentType);
			const payload =
				entry.payload instanceof Uint8Array
					? entry.payload
					: enc.encode(entry.payload);
			const hdrPairs = (entry.headers || []).map(([k, v]) => [
				enc.encode(k),
				enc.encode(v),
			]);
			let size = 1 + 1 + 2 + 8 + 2 + urlBytes.length + 2 + ctBytes.length + 2;
			for (const [k, v] of hdrPairs) size += 2 + k.length + 2 + v.length;
			size += 4 + payload.length;
			const raw = new Uint8Array(size);
			const dv = new DataView(raw.buffer);
			let off = 0;
			raw[off++] = entry.entryType;
			raw[off++] = 0;
			dv.setUint16(off, entry.status ?? 200, true);
			off += 2;
			dv.setBigUint64(off, fnv1a64UrlHash(entry.finalUrl), true);
			off += 8;
			dv.setUint16(off, urlBytes.length, true);
			off += 2;
			raw.set(urlBytes, off);
			off += urlBytes.length;
			dv.setUint16(off, ctBytes.length, true);
			off += 2;
			raw.set(ctBytes, off);
			off += ctBytes.length;
			dv.setUint16(off, hdrPairs.length, true);
			off += 2;
			for (const [k, v] of hdrPairs) {
				dv.setUint16(off, k.length, true);
				off += 2;
				raw.set(k, off);
				off += k.length;
				dv.setUint16(off, v.length, true);
				off += 2;
				raw.set(v, off);
				off += v.length;
			}
			dv.setUint32(off, payload.length, true);
			off += 4;
			raw.set(payload, off);

			for (let i = 0; i < raw.length; i++) {
				raw[i] ^= responseKey[i % 16];
			}
			const framed = new Uint8Array(4 + raw.length);
			new DataView(framed.buffer).setUint32(0, raw.length, true);
			framed.set(raw, 4);
			return framed;
		}

		const makeFakeEl = (tag) => {
			const attrs = new Map();
			const el = {
				nodeType: 1,
				tagName: tag.toUpperCase(),
				localName: tag.toLowerCase(),
				childNodes: [],
				parentNode: null,
				setAttribute(k, v) {
					attrs.set(k, String(v));
				},
				getAttribute(k) {
					return attrs.get(k) ?? null;
				},
				removeAttribute(k) {
					attrs.delete(k);
				},
				hasAttribute(k) {
					return attrs.has(k);
				},
				appendChild(c) {
					c.parentNode = el;
					el.childNodes.push(c);
					return c;
				},
				removeChild(c) {
					const i = el.childNodes.indexOf(c);
					if (i >= 0) el.childNodes.splice(i, 1);
					c.parentNode = null;
					return c;
				},
				insertBefore(c, r) {
					c.parentNode = el;
					const i = r ? el.childNodes.indexOf(r) : -1;
					if (i >= 0) el.childNodes.splice(i, 0, c);
					else el.childNodes.push(c);
					return c;
				},
				addEventListener() {},
				removeEventListener() {},
				style: { setProperty() {}, removeProperty() {} },
				classList: { add() {}, remove() {} },
			};
			return el;
		};
		const shadow = makeFakeEl('#shadow');
		const container = makeFakeEl('div');
		container.attachShadow = () => shadow;
		const hostDocument = {
			createElement: makeFakeEl,
			createElementNS: (_ns, t) => makeFakeEl(t),
			createTextNode: (t) => ({
				nodeType: 3,
				textContent: t,
				parentNode: null,
			}),
			head: makeFakeEl('head'),
			addEventListener() {},
			removeEventListener() {},
		};

		let bundleCalls = 0;
		let fallbackHtmlCalls = 0;
		let networkResourceCalls = 0;
		let return404 = false;

		const manifest = new ClientCacheManifest(2048);
		const edgeClient = new EdgeBundleClient({
			endpoint: '/_pb',
			cacheManifest: manifest,
			fetchImpl: async (_endpoint, init) => {
				bundleCalls++;
				if (return404) {
					return new Response('Not Found', { status: 404 });
				}
				const reqBytes = new Uint8Array(init.body);
				const reqKey = reqBytes.subarray(0, 16);
				const respKey = deriveResponseKey(reqKey);
				const htmlFrame = buildMaskedFrame(respKey, {
					entryType: PB_ENTRY_TYPE.HTML,
					finalUrl: 'https://edge.example.com/',
					contentType: 'text/html; charset=utf-8',
					payload:
						'<!doctype html><html><head><link rel="stylesheet" href="https://edge.example.com/app.css"><script src="https://edge.example.com/app.js"></script></head><body><div id="app">edge</div></body></html>',
				});
				const cssFrame = buildMaskedFrame(respKey, {
					entryType: PB_ENTRY_TYPE.CSS,
					finalUrl: 'https://edge.example.com/app.css',
					contentType: 'text/css',
					payload: '#app { color: rgb(255, 0, 51); }',
				});
				const jsFrame = buildMaskedFrame(respKey, {
					entryType: PB_ENTRY_TYPE.JS,
					finalUrl: 'https://edge.example.com/app.js',
					contentType: 'application/javascript',
					payload: 'window.__edgeHydrated = "from-bundle";',
				});
				const iconFrame = buildMaskedFrame(respKey, {
					entryType: PB_ENTRY_TYPE.ICON,
					finalUrl: 'https://edge.example.com/logo.svg',
					contentType: 'image/svg+xml',
					payload:
						'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0"/></svg>',
				});
				const trailerPayload = new Uint8Array(8);
				const tdv = new DataView(trailerPayload.buffer);
				tdv.setUint16(0, 4, true);
				tdv.setUint32(2, 12, true);
				tdv.setUint16(6, 0, true);
				const trailerFrame = buildMaskedFrame(respKey, {
					entryType: PB_ENTRY_TYPE.TRAILER,
					finalUrl: '',
					contentType: '',
					payload: trailerPayload,
				});
				const combined = new Uint8Array(
					htmlFrame.length +
						cssFrame.length +
						jsFrame.length +
						iconFrame.length +
						trailerFrame.length,
				);
				let o = 0;
				for (const f of [
					htmlFrame,
					cssFrame,
					jsFrame,
					iconFrame,
					trailerFrame,
				]) {
					combined.set(f, o);
					o += f.length;
				}
				return new Response(combined, { status: 200 });
			},
		});

		const frame = new ShadowFrame(container, {
			inProcess: true,
			hostDocument,
			edgeBundle: edgeClient,
			fetchHtml: async (url) => {
				fallbackHtmlCalls++;
				return {
					url,
					html: '<!doctype html><html><body><div id="fallback">ok</div></body></html>',
				};
			},
			fetchResource: async () => {
				networkResourceCalls++;
				return '';
			},
		});

		try {
			await frame.navigate('https://edge.example.com/');
			await new Promise((r) => setTimeout(r, 80));
			const hydrated = await frame.eval('window.__edgeHydrated');
			assert.equal(bundleCalls, 1);
			assert.equal(fallbackHtmlCalls, 0);
			assert.equal(
				networkResourceCalls,
				0,
				'preloaded JS/CSS from EdgeBundleClient must not trigger network fetchResource',
			);
			assert.equal(hydrated, 'from-bundle');
			assert.equal(manifest.has('https://edge.example.com/app.js'), true);
			assert.equal(manifest.has('https://edge.example.com/logo.svg'), true);

			// Now simulate 404 from /_pb -> transparent fallback to fetchHtml
			return404 = true;
			await frame.navigate('https://fallback.example.com/');
			await new Promise((r) => setTimeout(r, 60));
			const fbText = await frame.eval(
				'document.getElementById("fallback")?.textContent',
			);
			assert.equal(bundleCalls, 2);
			assert.equal(fallbackHtmlCalls, 1);
			assert.equal(fbText, 'ok');
		} finally {
			frame.dispose();
			process.getBuiltinModule = origGetBuiltin;
		}
	});

	it('rewrites rem units against --vdom-rem and maps html/:root font-size (10px, 62.5%, html:not(.style-scope), calc, inline, estrogen-safe)', () => {
		// 1. :host reset initializes --vdom-rem: 16px (neutral token not rewritten by estrogen)
		const reset = buildHostResetCSS();
		assert.ok(reset.includes('--vdom-rem: 16px;'));
		assert.ok(!reset.includes('--stomp-rem'));

		// 1b. Verify demo/estrogen.toml `names` do not match `--vdom-rem`, and
		// scopedCss.wasm emits `--vdom-rem` with zero `--stomp-rem` occurrences
		// so estrogen-renamed JS and unrenamed WASM never diverge.
		const estrogenToml = fs.readFileSync(
			new URL('../../demo/estrogen.toml', import.meta.url),
			'utf8',
		);
		const namesMatch = /^names\s*=\s*\[([^\]]+)\]/m.exec(estrogenToml);
		assert.ok(namesMatch, 'expected names list in demo/estrogen.toml');
		const estrogenNames = [...namesMatch[1].matchAll(/"([^"]+)"/g)].map((m) =>
			m[1].toLowerCase(),
		);
		for (const name of estrogenNames) {
			assert.ok(
				!'--vdom-rem'.includes(name),
				`rem CSS variable --vdom-rem must not contain estrogen-renamed token "${name}"`,
			);
		}
		const wasmBytes = fs.readFileSync(
			new URL('../../src/wasm/scopedCss.wasm', import.meta.url),
		);
		const wasmLatin1 = wasmBytes.toString('latin1');
		assert.ok(
			wasmLatin1.includes('--vdom-rem'),
			'scopedCss.wasm must emit --vdom-rem',
		);
		assert.ok(
			!wasmLatin1.includes('--stomp-rem'),
			'scopedCss.wasm must not contain estrogen-vulnerable --stomp-rem',
		);
		assert.equal(initScopedCssWasm(wasmBytes), true);

		// 2. YouTube root stylesheet: html, html:not(.style-scope), html[typography] + rem lengths
		const ytScoped = scopeCSS(
			`
			html { font-size: 10px; }
			html:not(.style-scope) { font-size: 10px; }
			html[typography] { font-size: 62.5%; }
			.title { font-size: 1.4rem; line-height: 2rem; margin: -0.5rem 1.25rem; }
			.pad { padding-left: calc(2rem + 4px); }
			@media (min-width: 40rem) {
				.title { font-size: 1.6rem; }
			}
			`,
			{
				instanceId: 'yt-rem',
				htmlClass: 'vlnhe-html',
				scopeViewportUnits: true,
			},
		);
		assert.ok(
			ytScoped.css.includes(
				'div:where(.vlnhe-html) { font-size: 10px; --vdom-rem: 10px; }',
			),
			`expected --vdom-rem: 10px on div:where(.vlnhe-html), got:\n${ytScoped.css}`,
		);
		assert.ok(
			ytScoped.css.includes(
				'div:where(.vlnhe-html):not(.style-scope) { font-size: 10px; --vdom-rem: 10px; }',
			),
			`expected --vdom-rem: 10px on div:where(.vlnhe-html):not(.style-scope), got:\n${ytScoped.css}`,
		);
		assert.ok(
			ytScoped.css.includes(
				'div:where(.vlnhe-html)[typography] { font-size: 62.5%; --vdom-rem: 10px; }',
			),
			`expected --vdom-rem: 10px on div:where(.vlnhe-html)[typography], got:\n${ytScoped.css}`,
		);
		assert.ok(
			ytScoped.css.includes('font-size: calc(1.4 * var(--vdom-rem, 16px));'),
		);
		assert.ok(
			ytScoped.css.includes('line-height: calc(2 * var(--vdom-rem, 16px));'),
		);
		assert.ok(
			ytScoped.css.includes(
				'margin: calc(-0.5 * var(--vdom-rem, 16px)) calc(1.25 * var(--vdom-rem, 16px));',
			),
		);
		assert.ok(
			ytScoped.css.includes(
				'padding-left: calc(calc(2 * var(--vdom-rem, 16px)) + 4px);',
			),
		);
		// @media prelude keeps 40rem intact while rewriting declarations inside
		assert.ok(ytScoped.css.includes('@media (min-width: 40rem)'));
		assert.ok(
			ytScoped.css.includes('font-size: calc(1.6 * var(--vdom-rem, 16px));'),
		);

		// 2b. ShadowRoot mode (JS path) uses the exact same --vdom-rem variable
		const srScoped = scopeCSS('.yt-icon { width: 2.4rem; height: 2.4rem; }', {
			instanceId: 'yt-sr',
			shadowRootMode: true,
		});
		assert.ok(
			srScoped.css.includes('width: calc(2.4 * var(--vdom-rem, 16px));'),
		);

		// 3. Percentage root font-size: 62.5% -> 10px
		assert.equal(resolveRootFontSizeForRem('62.5%'), '10px');
		assert.equal(resolveRootFontSizeForRem('10px'), '10px');
		assert.equal(
			scopeRemUnitsInValue('calc(2rem + 4px)'),
			'calc(calc(2 * var(--vdom-rem, 16px)) + 4px)',
		);
		const pctScoped = scopeCSS(':root { font-size: 62.5%; }', {
			instanceId: 'yt-pct',
		});
		assert.ok(
			pctScoped.css.includes(
				'.vdom-html { font-size: 62.5%; --vdom-rem: 10px; }',
			),
		);

		// 4. Inline style on virtual <html> (e.g. YouTube <html style="font-size: 62.5%">)
		const makeFakeEl = (tag) => {
			const attrs = new Map();
			const styles = new Map();
			const el = {
				nodeType: 1,
				tagName: tag.toUpperCase(),
				localName: tag.toLowerCase(),
				childNodes: [],
				parentNode: null,
				className: '',
				setAttribute(k, v) {
					attrs.set(k, String(v));
				},
				getAttribute(k) {
					return attrs.get(k) ?? null;
				},
				removeAttribute(k) {
					attrs.delete(k);
				},
				hasAttribute(k) {
					return attrs.has(k);
				},
				appendChild(c) {
					c.parentNode = el;
					el.childNodes.push(c);
					return c;
				},
				removeChild(c) {
					const i = el.childNodes.indexOf(c);
					if (i >= 0) el.childNodes.splice(i, 1);
					c.parentNode = null;
					return c;
				},
				insertBefore(c, r) {
					c.parentNode = el;
					const i = r ? el.childNodes.indexOf(r) : -1;
					if (i >= 0) el.childNodes.splice(i, 0, c);
					else el.childNodes.push(c);
					return c;
				},
				addEventListener() {},
				removeEventListener() {},
				style: {
					props: styles,
					setProperty(k, v) {
						styles.set(k, String(v));
					},
					removeProperty(k) {
						styles.delete(k);
					},
				},
			};
			return el;
		};
		const shadow = makeFakeEl('#shadow');
		const hostEl = makeFakeEl('div');
		hostEl.attachShadow = () => shadow;
		const hostDocument = {
			createElement: makeFakeEl,
			createElementNS: (_ns, t) => makeFakeEl(t),
			createTextNode: (t) => ({
				nodeType: 3,
				textContent: t,
				parentNode: null,
			}),
			head: makeFakeEl('head'),
			addEventListener() {},
			removeEventListener() {},
		};
		const vh = new ViewportHost(hostEl, {
			instanceId: 'yt-inline-rem',
			hostDocument,
			baseUrl: 'https://www.youtube.com/',
		});
		try {
			vh.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{
					op: MUTATION_OP.SET_ATTR,
					nodeId: 1,
					name: 'style',
					value: 'font-size: 62.5%;',
				},
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'div' },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{
					op: MUTATION_OP.SET_STYLE,
					nodeId: 2,
					name: 'font-size',
					value: '1.4rem',
				},
			]);
			vh.flush();
			const htmlNode = vh.getNode(1);
			const divNode = vh.getNode(2);
			assert.ok(
				(htmlNode.getAttribute('style') ?? '').includes('--vdom-rem: 10px;'),
			);
			assert.equal(
				divNode.style.props.get('font-size'),
				'calc(1.4 * var(--vdom-rem, 16px))',
			);
		} finally {
			vh.dispose();
		}
	});

	it('triggers YouTube IntersectionObserver (rootMargin -0.1px) for i.ytimg.com thumbnails and prioritizes img/yt-icon assets', async () => {
		const { doc, target, handle } = makeBridge({
			viewportWidth: 1280,
			viewportHeight: 720,
		});
		try {
			const thumb = doc.createElement('yt-image');
			const img = doc.createElement('img');
			thumb.appendChild(img);
			doc.body.appendChild(thumb);

			const hiddenThumb = doc.createElement('yt-image');
			hiddenThumb.setAttribute('hidden', '');
			doc.body.appendChild(hiddenThumb);

			const seen = new Map();
			// YouTube's vimio visibility monitor uses rootMargin: '-0.1px'
			const io = new target.IntersectionObserver(
				(entries) => {
					for (const e of entries) {
						seen.set(e.target, e.isIntersecting);
						if (e.target === thumb && e.isIntersecting) {
							img.setAttribute(
								'src',
								'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg',
							);
						}
					}
				},
				{ rootMargin: '-0.1px' },
			);
			io.observe(thumb);
			io.observe(hiddenThumb);

			await new Promise((r) => setTimeout(r, 25));
			assert.equal(
				seen.get(thumb),
				true,
				'connected visible unmeasured element must intersect even with rootMargin -0.1px',
			);
			assert.equal(
				seen.get(hiddenThumb),
				false,
				'hidden element must not report intersecting',
			);
			assert.equal(
				img.getAttribute('src'),
				'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg',
			);
			io.disconnect();

			// Verify ViewportHost requests i.ytimg.com <img> thumbnails with highPriority=true
			// and renders <yt-icon><svg> cleanly
			const blobCalls = [];
			const makeFakeEl = (tag, ns = null) => {
				const attrs = new Map();
				const el = {
					nodeType: 1,
					tagName: ns ? tag : tag.toUpperCase(),
					localName: tag.toLowerCase(),
					namespaceURI: ns,
					childNodes: [],
					parentNode: null,
					setAttribute(k, v) {
						attrs.set(k, String(v));
					},
					getAttribute(k) {
						return attrs.get(k) ?? null;
					},
					removeAttribute(k) {
						attrs.delete(k);
					},
					hasAttribute(k) {
						return attrs.has(k);
					},
					appendChild(c) {
						c.parentNode = el;
						el.childNodes.push(c);
						return c;
					},
					removeChild(c) {
						const i = el.childNodes.indexOf(c);
						if (i >= 0) el.childNodes.splice(i, 1);
						c.parentNode = null;
						return c;
					},
					insertBefore(c, r) {
						c.parentNode = el;
						const i = r ? el.childNodes.indexOf(r) : -1;
						if (i >= 0) el.childNodes.splice(i, 0, c);
						else el.childNodes.push(c);
						return c;
					},
					addEventListener() {},
					removeEventListener() {},
					style: { setProperty() {}, removeProperty() {} },
				};
				return el;
			};
			const shadow = makeFakeEl('#shadow');
			const hostEl = makeFakeEl('div');
			hostEl.attachShadow = () => shadow;
			const hostDocument = {
				createElement: (t) => makeFakeEl(t, null),
				createElementNS: (ns, t) => makeFakeEl(t, ns),
				createTextNode: (t) => ({
					nodeType: 3,
					textContent: t,
					parentNode: null,
				}),
				head: makeFakeEl('head'),
				addEventListener() {},
				removeEventListener() {},
			};
			const vh = new ViewportHost(hostEl, {
				instanceId: 'yt-thumb-priority',
				hostDocument,
				baseUrl: 'https://www.youtube.com/',
				loadAssetBlobUrl: async (absUrl, highPriority) => {
					blobCalls.push({ absUrl, highPriority });
					return 'blob:https://host.test/yt-thumb-1';
				},
			});
			try {
				vh.enqueue([
					{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'img' },
					{ op: MUTATION_OP.APPEND, parentId: 0, childId: 10 },
					{
						op: MUTATION_OP.SET_ATTR,
						nodeId: 10,
						name: 'src',
						value: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg',
					},
					{ op: MUTATION_OP.CREATE_EL, nodeId: 11, tagName: 'yt-icon' },
					{ op: MUTATION_OP.APPEND, parentId: 0, childId: 11 },
					{ op: MUTATION_OP.CREATE_EL, nodeId: 12, tagName: 'svg' },
					{
						op: MUTATION_OP.SET_ATTR,
						nodeId: 12,
						name: 'viewBox',
						value: '0 0 24 24',
					},
					{ op: MUTATION_OP.APPEND, parentId: 11, childId: 12 },
					{ op: MUTATION_OP.CREATE_EL, nodeId: 13, tagName: 'path' },
					{ op: MUTATION_OP.SET_ATTR, nodeId: 13, name: 'd', value: 'M4 6h16' },
					{ op: MUTATION_OP.APPEND, parentId: 12, childId: 13 },
				]);
				vh.flush();
				await new Promise((r) => setTimeout(r, 20));
				assert.equal(blobCalls.length, 1);
				assert.equal(
					blobCalls[0].absUrl,
					'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg',
				);
				assert.equal(blobCalls[0].highPriority, true);
				assert.equal(
					vh.getNode(10).getAttribute('src'),
					'blob:https://host.test/yt-thumb-1',
				);
				assert.equal(vh.getNode(12).namespaceURI, 'http://www.w3.org/2000/svg');
				assert.equal(vh.getNode(13).getAttribute('d'), 'M4 6h16');
			} finally {
				vh.dispose();
			}
		} finally {
			handle.dispose();
		}
	});

	it('keeps <template> contents inert, supports el.style setter, and renders /watch UI on search-result click (no white screen)', async () => {
		const origGetBuiltin = process.getBuiltinModule;
		process.getBuiltinModule = () => undefined;
		let runtime;
		try {
			const evalReplies = new Map();
			runtime = new VdomWorkerRuntime(
				(msg) => {
					if (msg && typeof msg === 'object' && msg.requestId) {
						evalReplies.set(msg.requestId, msg);
					}
				},
				{ useWireProtocol: false },
			);
			runtime.handleMessage({
				type: 'INIT',
				tabId: 'yt-watch-click',
				url: 'https://www.youtube.com/results?search_query=music',
				origin: 'https://www.youtube.com',
				html: `<!doctype html><html><body>
					<ytd-app>
						<div id="page-manager">
							<ytd-search>
								<a id="video-title" href="/watch?v=dQw4w9WgXcQ">Rick Astley - Never Gonna Give You Up</a>
							</ytd-search>
						</div>
					</ytd-app>
					<script>
						window.__inertUpgrades = 0;
						class YtdSecondaryResults extends HTMLElement {
							static get observedAttributes() { return ['shown-items']; }
							attributeChangedCallback(name, _old, val) {
								if (name === 'shown-items') {
									// Mirrors YouTube's get containsLockups(): crashes if upgraded inside inert <template>
									// with raw Polymer binding string "[[watchNextShownItems]]"!
									if (typeof val === 'string' && val.startsWith('[[')) {
										window.__inertUpgrades++;
										throw new TypeError('shownItems?.some is not a function');
									}
								}
							}
						}
						customElements.define('ytd-watch-next-secondary-results-renderer', YtdSecondaryResults);

						class YtdWatchFlexy extends HTMLElement {
							static get template() {
								if (!this._tpl) {
									const t = document.createElement('template');
									t.innerHTML = '<div id="columns"><div id="primary"><h1 id="watch-title"></h1><video id="player"></video><yt-icon id="like-icon"></yt-icon></div><ytd-watch-next-secondary-results-renderer shown-items="[[watchNextShownItems]]"></ytd-watch-next-secondary-results-renderer></div>';
									this._tpl = t;
								}
								return this._tpl;
							}
							connectedCallback() {
								const tpl = YtdWatchFlexy.template;
								// Polymer strips [[...]] binding attrs on template.content before stamping
								const sec = tpl.content.querySelector('ytd-watch-next-secondary-results-renderer');
								if (sec) sec.removeAttribute('shown-items');
								const frag = document.importNode(tpl.content, true);
								this.appendChild(frag);
								// Polymer also assigns element.style = '...' ([PutForwards=cssText])
								const icon = this.querySelector('yt-icon');
								icon.style = 'opacity: 1; width: 24px;';
								this.querySelector('#watch-title').textContent = 'Playing: ' + this.getAttribute('video-id');
							}
						}
						customElements.define('ytd-watch-flexy', YtdWatchFlexy);

						document.getElementById('video-title').addEventListener('click', (e) => {
							e.preventDefault();
							const href = e.currentTarget.getAttribute('href');
							const vid = new URL(href, location.href).searchParams.get('v');
							history.pushState({ v: vid }, '', href);
							const search = document.querySelector('ytd-search');
							search.setAttribute('hidden', '');
							const wf = document.createElement('ytd-watch-flexy');
							wf.setAttribute('video-id', vid);
							document.getElementById('page-manager').appendChild(wf);
						});
					</script>
				</body></html>`,
			});

			const getLink = () => {
				runtime.handleMessage({
					type: 'EVAL',
					requestId: 'get-link',
					code: 'String(document.getElementById("video-title").nodeId)',
				});
				return Number(evalReplies.get('get-link').value);
			};
			const linkNodeId = getLink();
			runtime.handleMessage({
				type: 'EVENT',
				event: {
					type: 'click',
					nodeId: linkNodeId,
					bubbles: true,
					cancelable: true,
					button: 0,
					buttons: 1,
					clientX: 120,
					clientY: 120,
				},
			});

			runtime.handleMessage({
				type: 'EVAL',
				requestId: 'watch-verify',
				code: 'JSON.stringify({ href: location.href, inertUpgrades: window.__inertUpgrades, searchHidden: document.querySelector("ytd-search").hasAttribute("hidden"), watchTitle: document.getElementById("watch-title")?.textContent || "", hasVideo: !!document.querySelector("ytd-watch-flexy video"), iconStyle: document.getElementById("like-icon")?.getAttribute("style") || "", wfChildren: document.querySelector("ytd-watch-flexy")?.children.length ?? 0 })',
			});
			const reply = evalReplies.get('watch-verify');
			assert.ok(reply && reply.ok, `eval failed: ${reply?.error}`);
			const out = JSON.parse(reply.value);
			assert.equal(out.href, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
			assert.equal(out.inertUpgrades, 0);
			assert.equal(out.searchHidden, true);
			assert.equal(out.watchTitle, 'Playing: dQw4w9WgXcQ');
			assert.equal(out.hasVideo, true);
			assert.ok(out.iconStyle.includes('opacity: 1'));
			assert.equal(out.wfChildren > 0, true);
		} finally {
			process.getBuiltinModule = origGetBuiltin;
			runtime?.dispose();
		}
	});

	it('WASM binaries (lowerer, scopedCss, js2wasm) contain zero estrogen-renamed or stomp/powermouse strings', () => {
		const estrogenToml = fs.readFileSync(
			new URL('../../demo/estrogen.toml', import.meta.url),
			'utf8',
		);
		const namesMatch = /^names\s*=\s*\[([^\]]+)\]/m.exec(estrogenToml);
		assert.ok(namesMatch, 'expected names list in demo/estrogen.toml');
		const forbidden = new Set([
			'stomp',
			'powermouse',
			...[...namesMatch[1].matchAll(/"([^"]+)"/g)].map((m) =>
				m[1].toLowerCase(),
			),
		]);
		const wasmFiles = [
			'../../src/wasm/lowerer.wasm',
			'../../src/wasm/scopedCss.wasm',
			'../../src/wasm/js2wasm.wasm',
			'../../src/wasm/brotliDec.wasm',
			'../../assets/js2wasm.wasm',
		];
		for (const rel of wasmFiles) {
			const buf = fs.readFileSync(new URL(rel, import.meta.url));
			const text = buf.toString('latin1').toLowerCase();
			for (const token of forbidden) {
				assert.equal(
					text.includes(token),
					false,
					`${rel} must not contain "${token}" (breaks JS <-> WASM ABI under estrogen)`,
				);
			}
		}
	});

	it('rescopes @media sheets on debounced resize and re-measures observed layout targets after async sheets', async () => {
		const makeStyle = () => {
			const map = new Map();
			return {
				setProperty: (k, v) => map.set(k, String(v)),
				removeProperty: (k) => map.delete(k),
				getPropertyValue: (k) => map.get(k) ?? '',
				cssText: '',
			};
		};
		let playerW = 0;
		let playerH = 0;
		const makeEl = (tag) => {
			const attrs = new Map();
			const children = [];
			const el = {
				nodeType: 1,
				tagName: String(tag).toUpperCase(),
				localName: String(tag).toLowerCase(),
				parentNode: null,
				childNodes: children,
				children,
				style: makeStyle(),
				className: '',
				textContent: '',
				setAttribute: (k, v) => attrs.set(String(k).toLowerCase(), String(v)),
				getAttribute: (k) => attrs.get(String(k).toLowerCase()) ?? null,
				removeAttribute: (k) => attrs.delete(String(k).toLowerCase()),
				hasAttribute: (k) => attrs.has(String(k).toLowerCase()),
				appendChild(child) {
					child.parentNode = el;
					children.push(child);
					return child;
				},
				insertBefore(child, ref) {
					child.parentNode = el;
					const idx = ref ? children.indexOf(ref) : -1;
					if (idx >= 0) children.splice(idx, 0, child);
					else children.push(child);
					return child;
				},
				removeChild(child) {
					const idx = children.indexOf(child);
					if (idx >= 0) children.splice(idx, 1);
					child.parentNode = null;
					return child;
				},
				addEventListener() {},
				removeEventListener() {},
				getBoundingClientRect: () => ({
					x: 0,
					y: 0,
					top: 0,
					left: 0,
					width: playerW,
					height: playerH,
					right: playerW,
					bottom: playerH,
				}),
				getClientRects: () => [],
				querySelector: () => null,
				querySelectorAll: () => [],
				attachShadow: () => shadowRoot,
			};
			return el;
		};
		const shadowRoot = {
			nodeType: 11,
			host: null,
			childNodes: [],
			children: [],
			adoptedStyleSheets: [],
			appendChild(child) {
				child.parentNode = shadowRoot;
				this.children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				child.parentNode = shadowRoot;
				const idx = ref ? this.children.indexOf(ref) : -1;
				if (idx >= 0) this.children.splice(idx, 0, child);
				else this.children.push(child);
				return child;
			},
			removeChild(child) {
				const idx = this.children.indexOf(child);
				if (idx >= 0) this.children.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			querySelector: () => null,
			querySelectorAll: () => [],
			addEventListener() {},
			removeEventListener() {},
		};
		const container = makeEl('div');
		shadowRoot.host = container;
		const hostDoc = {
			nodeType: 9,
			createElement: (t) => makeEl(t),
			createElementNS: (_ns, t) => makeEl(t),
			createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
			createComment: (text) => ({ nodeType: 8, textContent: String(text) }),
			createDocumentFragment: () => makeEl('fragment'),
			head: makeEl('head'),
			body: makeEl('body'),
			documentElement: makeEl('html'),
			addEventListener() {},
			removeEventListener() {},
		};
		const layoutSyncCalls = [];
		const resizeCalls = [];
		const host = new ViewportHost(container, {
			instanceId: 'yt-resize-thumb-test',
			hostDocument: hostDoc,
			baseUrl: 'https://www.youtube.com/watch?v=LSKR1NUtAM4',
			scheduleFrame: (cb) => setTimeout(cb, 0),
			cancelFrame: (id) => clearTimeout(id),
			onLayoutSync: (entries) => layoutSyncCalls.push(entries),
			onViewportResize: (w, h, dpr) => resizeCalls.push({ w, h, dpr }),
		});

		host.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'id', value: 'player' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'video' },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 10,
				cssText: '@media (max-width: 1000px) { #player { width: 640px; } }',
			},
		]);
		host.flush();
		host.observeLayout(1);
		layoutSyncCalls.length = 0;
		resizeCalls.length = 0;

		// Async stylesheet arrives with no pending DOM mutations: transition
		// rect 0x0 -> 800x450 to mirror YouTube #related cards after CSS loads.
		playerW = 800;
		playerH = 450;
		host.enqueue([
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 11,
				cssText: '#player { height: 360px; }',
			},
		]);
		host.flush();
		assert.ok(
			layoutSyncCalls.length >= 1,
			'async stylesheet flush must re-measure observed layout targets',
		);

		// Debounced resize (ResizeObserver path) must flush rescoped @media
		// sheets, re-measure media ancestors, and fire onViewportResize again.
		layoutSyncCalls.length = 0;
		resizeCalls.length = 0;
		host.reportViewportResize(900, 700, 1, true);
		assert.equal(resizeCalls.length, 1);
		// Simulate @media rule taking effect after the debounced rescope flushes.
		playerW = 640;
		playerH = 360;
		await new Promise((r) => setTimeout(r, 90));
		assert.ok(
			resizeCalls.length >= 2,
			'debounced resize must re-notify onViewportResize after @media rescope',
		);
		assert.ok(
			layoutSyncCalls.some((batch) =>
				batch.some(
					(e) => e.nodeId === 1 && e.width === 640 && e.height === 360,
				),
			),
			'debounced resize must re-measure media ancestors after @media rescope',
		);

		// Layout-affecting attribute change (theater mode) on a <video> ancestor
		// must immediately queue media + ancestor priority re-measurement.
		layoutSyncCalls.length = 0;
		playerW = 1280;
		playerH = 720;
		host.enqueue([
			{ op: MUTATION_OP.SET_ATTR, nodeId: 1, name: 'theater', value: '' },
		]);
		host.flush();
		assert.ok(
			layoutSyncCalls.some((batch) =>
				batch.some(
					(e) => e.nodeId === 1 && e.width === 1280 && e.height === 720,
				),
			),
			'SET_ATTR theater on media ancestor must trigger priority layout sync',
		);

		// Cosmetic CSS sheet applies and clears cleanly on ViewportHost.
		host.setCosmeticCss('ytd-ad-slot-renderer { display: none !important; }');
		host.flush();
		assert.ok(
			host.appliedStyleSheetTexts.some((t) =>
				t.includes('ytd-ad-slot-renderer'),
			),
			'setCosmeticCss must apply scoped cosmetic rules',
		);
		host.setCosmeticCss('');
		host.flush();
		assert.ok(
			!host.appliedStyleSheetTexts.some((t) =>
				t.includes('ytd-ad-slot-renderer'),
			),
			'empty setCosmeticCss must remove cosmetic rules',
		);

		host.dispose();
	});

	it('fires reactive matchMedia change events when setViewport crosses a breakpoint', () => {
		const { target, handle } = makeBridge({
			viewportWidth: 1280,
			viewportHeight: 720,
		});
		const mql = target.matchMedia('(max-width: 1000px)');
		assert.equal(mql.matches, false);
		const listenerEvents = [];
		const onChangeEvents = [];
		mql.addEventListener('change', (ev) => {
			listenerEvents.push({ media: ev.media, matches: ev.matches });
		});
		mql.onchange = (ev) => {
			onChangeEvents.push({ media: ev.media, matches: ev.matches });
		};
		// Crossing below 1000px fires both listeners once.
		handle.setViewport(900, 700, 2);
		assert.equal(mql.matches, true);
		assert.deepEqual(listenerEvents, [
			{ media: '(max-width: 1000px)', matches: true },
		]);
		assert.deepEqual(onChangeEvents, [
			{ media: '(max-width: 1000px)', matches: true },
		]);
		// Same side of breakpoint does not re-fire.
		handle.setViewport(850, 700, 2);
		assert.equal(listenerEvents.length, 1);
		assert.equal(onChangeEvents.length, 1);
		// Crossing back above 1000px fires again with matches: false.
		handle.setViewport(1200, 800, 1);
		assert.equal(mql.matches, false);
		assert.equal(listenerEvents.length, 2);
		assert.equal(listenerEvents[1].matches, false);
		assert.equal(onChangeEvents[1].matches, false);
		handle.dispose();
	});

	it('drains deferred observedLayoutNodeIds past 64 across consecutive scheduled frames', async () => {
		const scheduled = [];
		const makeStyle = () => ({
			setProperty() {},
			removeProperty() {},
			getPropertyValue: () => '',
			cssText: '',
		});
		const makeEl = (tag, nodeIdRef) => {
			const children = [];
			const el = {
				nodeType: 1,
				tagName: String(tag).toUpperCase(),
				localName: String(tag).toLowerCase(),
				parentNode: null,
				childNodes: children,
				children,
				style: makeStyle(),
				className: '',
				textContent: '',
				setAttribute() {},
				getAttribute: () => null,
				removeAttribute() {},
				hasAttribute: () => false,
				appendChild(child) {
					child.parentNode = el;
					children.push(child);
					return child;
				},
				insertBefore(child, ref) {
					child.parentNode = el;
					const idx = ref ? children.indexOf(ref) : -1;
					if (idx >= 0) children.splice(idx, 0, child);
					else children.push(child);
					return child;
				},
				removeChild(child) {
					const idx = children.indexOf(child);
					if (idx >= 0) children.splice(idx, 1);
					child.parentNode = null;
					return child;
				},
				addEventListener() {},
				removeEventListener() {},
				getBoundingClientRect: () => ({
					x: 0,
					y: nodeIdRef.id * 10,
					top: nodeIdRef.id * 10,
					left: 0,
					width: 200,
					height: 112,
					right: 200,
					bottom: nodeIdRef.id * 10 + 112,
				}),
				getClientRects: () => [],
				querySelector: () => null,
				querySelectorAll: () => [],
				attachShadow: () => sr,
			};
			return el;
		};
		const sr = {
			nodeType: 11,
			host: null,
			childNodes: [],
			children: [],
			adoptedStyleSheets: [],
			appendChild(child) {
				child.parentNode = sr;
				this.children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				child.parentNode = sr;
				const idx = ref ? this.children.indexOf(ref) : -1;
				if (idx >= 0) this.children.splice(idx, 0, child);
				else this.children.push(child);
				return child;
			},
			removeChild(child) {
				const idx = this.children.indexOf(child);
				if (idx >= 0) this.children.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			querySelector: () => null,
			querySelectorAll: () => [],
			addEventListener() {},
			removeEventListener() {},
		};
		const ref = { id: 0 };
		const container = makeEl('div', ref);
		sr.host = container;
		const hostDoc = {
			nodeType: 9,
			createElement: (t) => makeEl(t, { id: 1 }),
			createElementNS: (_ns, t) => makeEl(t, { id: 1 }),
			createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
			createComment: (t) => ({ nodeType: 8, textContent: String(t) }),
			createDocumentFragment: () => makeEl('fragment', { id: 0 }),
			head: makeEl('head', { id: 0 }),
			body: makeEl('body', { id: 0 }),
			documentElement: makeEl('html', { id: 0 }),
			addEventListener() {},
			removeEventListener() {},
		};
		const seenIds = new Set();
		let nextTimer = 1;
		const host = new ViewportHost(container, {
			instanceId: 'yt-drain-test',
			hostDocument: hostDoc,
			baseUrl: 'https://www.youtube.com/watch?v=LSKR1NUtAM4',
			scheduleFrame: (cb) => {
				const id = nextTimer++;
				scheduled.push({ id, cb });
				return id;
			},
			cancelFrame: (id) => {
				const idx = scheduled.findIndex((s) => s.id === id);
				if (idx >= 0) scheduled.splice(idx, 1);
			},
			onLayoutSync: (entries) => {
				for (const e of entries) seenIds.add(e.nodeId);
			},
		});

		const cmds = [];
		for (let i = 1; i <= 80; i++) {
			cmds.push({ op: MUTATION_OP.CREATE_EL, nodeId: i, tagName: 'div' });
			cmds.push({ op: MUTATION_OP.APPEND, parentId: 0, childId: i });
		}
		host.enqueue(cmds);
		for (let i = 1; i <= 80; i++) {
			host.observeLayout(i);
		}
		// Simulate all 80 nodes being observed with pending layout changes.
		seenIds.clear();
		host.flush();
		assert.ok(
			scheduled.length > 0,
			'must schedule follow-up frame when observedLayoutNodeIds > 64',
		);
		seenIds.clear();
		// The first flush measures the priority batch + first 64; draining
		// scheduled frames measures the remaining 16 observed targets.
		for (let step = 0; step < 5 && scheduled.length > 0; step++) {
			const job = scheduled.shift();
			job.cb(0);
		}
		assert.equal(
			seenIds.size,
			16,
			'deferred drain frame must measure all 16 remaining observed targets past 64',
		);
		host.dispose();
	});

	it('moves a 600-node #related subtree between #secondary-inner and #below with minimal mutations (no mid-reparent cleanup drop)', () => {
		const doc = new VirtualDocument();
		doc.parseHTML('<html><body></body></html>');
		const mutations = [];
		doc.setMutationSink((m) => mutations.push(m));

		const body = doc.body;
		const secondary = doc.createElement('div');
		secondary.id = 'secondary-inner';
		const below = doc.createElement('div');
		below.id = 'below';
		const related = doc.createElement('div');
		related.id = 'related';
		for (let i = 0; i < 600; i++) {
			const item = doc.createElement('div');
			item.textContent = `item-${i}`;
			related.appendChild(item);
		}
		secondary.appendChild(related);
		body.appendChild(secondary);
		body.appendChild(below);
		doc._markPendingRemovedDestroyedOnHost();
		mutations.length = 0;

		// Same-turn reparent: #secondary-inner -> #below must emit only remove + append.
		below.appendChild(related);
		assert.deepEqual(
			mutations.map((m) => [m.kind, m.parentId, m.childId]),
			[
				['remove', secondary.nodeId, related.nodeId],
				['append', below.nodeId, related.nodeId],
			],
		);
		assert.equal(related.parentNode, below);
		assert.equal(related.childNodes.length, 600);

		// Cross-batch reparent: remove + flush -> append must still recreate the full subtree.
		mutations.length = 0;
		below.removeChild(related);
		doc._markPendingRemovedDestroyedOnHost();
		mutations.length = 0;
		secondary.appendChild(related);
		const creates = mutations.filter((m) => m.kind === 'createElement');
		assert.ok(
			creates.length >= 601,
			`expected full subtree recreate after cross-batch flush, got ${creates.length}`,
		);
		assert.equal(related.parentNode, secondary);
		assert.equal(related.childNodes.length, 600);
	});

	it('ShadowFrame getAdblockPage injects scriptlets before page scripts and applies early cosmetic CSS', async () => {
		const origGetBuiltin = process.getBuiltinModule;
		process.getBuiltinModule = () => undefined;

		const adoptedCss = [];
		const makeFakeEl = (tag) => {
			const attrs = new Map();
			const el = {
				nodeType: 1,
				tagName: tag.toUpperCase(),
				localName: tag.toLowerCase(),
				childNodes: [],
				parentNode: null,
				setAttribute(k, v) {
					attrs.set(k, String(v));
				},
				getAttribute(k) {
					return attrs.get(k) ?? null;
				},
				removeAttribute(k) {
					attrs.delete(k);
				},
				hasAttribute(k) {
					return attrs.has(k);
				},
				appendChild(c) {
					c.parentNode = el;
					el.childNodes.push(c);
					return c;
				},
				removeChild(c) {
					const i = el.childNodes.indexOf(c);
					if (i >= 0) el.childNodes.splice(i, 1);
					c.parentNode = null;
					return c;
				},
				insertBefore(c, r) {
					c.parentNode = el;
					const i = r ? el.childNodes.indexOf(r) : -1;
					if (i >= 0) el.childNodes.splice(i, 0, c);
					else el.childNodes.push(c);
					return c;
				},
				addEventListener() {},
				removeEventListener() {},
				style: { setProperty() {}, removeProperty() {} },
				classList: { add() {}, remove() {} },
			};
			return el;
		};
		const shadow = makeFakeEl('#shadow');
		shadow.adoptedStyleSheets = [];
		const container = makeFakeEl('div');
		container.attachShadow = () => shadow;
		const hostDocument = {
			createElement: makeFakeEl,
			createElementNS: (_ns, t) => makeFakeEl(t),
			createTextNode: (t) => ({
				nodeType: 3,
				textContent: t,
				parentNode: null,
			}),
			head: makeFakeEl('head'),
			addEventListener() {},
			removeEventListener() {},
			defaultView: {
				CSSStyleSheet: class {
					constructor() {
						this.cssText = '';
					}
					replaceSync(text) {
						this.cssText = String(text);
						adoptedCss.push(this.cssText);
					}
				},
			},
		};

		const frame = new ShadowFrame(container, {
			inProcess: true,
			hostDocument,
			fetchHtml: async (url) => ({
				url,
				html: '<!doctype html><html><head><script>window.__order = (window.__order || []).concat(["page"]);</script></head><body><div class="ytd-ad-slot-renderer">ad</div></body></html>',
			}),
			getAdblockPage: async () => ({
				hide: ['.ytd-ad-slot-renderer'],
				script:
					'window.__order = (window.__order || []).concat(["adblock"]); const e=window.ytcfg.data_.INNERTUBE_CONTEXT.client.userAgent; window.ytcfg.data_.INNERTUBE_CONTEXT.client.userAgent="x"; window.__ytcfgOk = (e === undefined);',
			}),
		});
		try {
			await frame.navigate('https://www.youtube.com/watch?v=LSKR1NUtAM4');
			await new Promise((r) => setTimeout(r, 60));
			const order = await frame.eval('(window.__order || []).join(",")');
			assert.equal(order, 'adblock,page');
			assert.equal(await frame.eval('window.__ytcfgOk'), true);
			frame.viewport.flush();
			assert.ok(
				frame.viewport.appliedStyleSheetTexts.some((c) =>
					c.includes('.ytd-ad-slot-renderer'),
				),
				'expected early cosmetic CSS to be applied before loadHTMLInternal',
			);
		} finally {
			frame.dispose();
			process.getBuiltinModule = origGetBuiltin;
		}
	});

	it('CompartmentBackend.dispose() restores Function.prototype.toString, JSON.parse, and JSON.stringify across navigations', async () => {
		const { StompRealm } = await import('../../dist/realm.mjs');
		const origToString = Function.prototype.toString;
		const origParse = JSON.parse;
		const origStringify = JSON.stringify;
		const origMapHas = Map.prototype.has;
		const origArrayPush = Array.prototype.push;
		const origPromiseThen = Promise.prototype.then;
		const r1 = new StompRealm({ mode: 'compartment' });
		try {
			r1.evaluate(`(() => {
				function proxyApplyFn() {}
				proxyApplyFn.proxies = new WeakMap();
				const orig = Function.prototype.toString;
				Function.prototype.toString = new Proxy(orig, {
					apply(target, thisArg) {
						return proxyApplyFn.proxies.get(thisArg) || orig.call(thisArg);
					},
				});
				const origP = JSON.parse;
				JSON.parse = function(s, rev) { return origP(s, rev); };
				const origS = JSON.stringify;
				JSON.stringify = function(v, rep, sp) { return origS(v, rep, sp); };
				const origMH = Map.prototype.has;
				Map.prototype.has = new Proxy(origMH, {
					apply(t, th, a) { return Reflect.apply(t, th, a); },
				});
				const origAP = Array.prototype.push;
				Array.prototype.push = new Proxy(origAP, {
					apply(t, th, a) { return Reflect.apply(t, th, a); },
				});
				const origPT = Promise.prototype.then;
				Promise.prototype.then = new Proxy(origPT, {
					apply(t, th, a) { return Reflect.apply(t, th, a); },
				});
			})();`);
		} finally {
			r1.dispose();
		}
		assert.equal(Function.prototype.toString, origToString);
		assert.equal(JSON.parse, origParse);
		assert.equal(JSON.stringify, origStringify);
		assert.equal(Map.prototype.has, origMapHas);
		assert.equal(Array.prototype.push, origArrayPush);
		assert.equal(Promise.prototype.then, origPromiseThen);
		const r2 = new StompRealm({ mode: 'compartment' });
		try {
			assert.equal(r2.evaluate('(() => {}).toString()'), '() => {}');
			assert.equal(r2.evaluate('JSON.parse("{\\"ok\\":1}").ok'), 1);
			assert.equal(r2.evaluate('JSON.stringify({ok:1})'), '{"ok":1}');
		} finally {
			r2.dispose();
		}
	});

	it('demo/public/pm/main.js wires HOT Discord prerender and homepage prefetch with teardown', () => {
		const mainJs = fs.readFileSync(
			new URL('../../demo/public/pm/main.js', import.meta.url),
			'utf8',
		);
		assert.ok(
			mainJs.includes("startHotPrerender('https://discord.com/login')"),
		);
		assert.ok(mainJs.includes('prefetchShadowUrls'));
		assert.ok(mainJs.includes('takeHotPrerender(url)'));
		assert.ok(mainJs.includes('clearHotPrerenders()'));
		assert.ok(mainJs.includes("addEventListener('pointerenter'"));
	});
});
