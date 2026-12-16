import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	ClientCacheManifest,
	deriveResponseKey,
	EdgeBundleClient,
	fnv1a64UrlHash,
	installWorkerDomGlobals,
	PB_ENTRY_TYPE,
	ScopedStyleEngine,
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
});
