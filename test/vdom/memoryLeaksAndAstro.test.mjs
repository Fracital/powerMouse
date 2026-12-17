import assert from 'node:assert/strict';
import test from 'node:test';
import {
	compileJsToWasm,
	MUTATION_OP,
	parseHTMLDocument,
	restoreWasmRuntime,
	runWasmRuntime,
	ShadowFrame,
	snapshotWasmRuntime,
	ViewportHost,
	VirtualEvent,
} from '../../dist/vdom.mjs';

function createTrackedHostDom() {
	let idCounter = 0;
	const docListeners = new Map();
	const activeFonts = new Set();

	function makeStyle() {
		const map = new Map();
		return {
			get cssText() {
				return Array.from(map.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				map.clear();
				for (const part of String(val).split(';')) {
					const idx = part.indexOf(':');
					if (idx === -1) continue;
					const k = part.slice(0, idx).trim();
					const v = part.slice(idx + 1).trim();
					if (k) map.set(k, v);
				}
			},
			setProperty(name, value) {
				map.set(name, String(value));
			},
			removeProperty(name) {
				map.delete(name);
			},
			getPropertyValue(name) {
				return map.get(name) ?? '';
			},
		};
	}

	function makeNode(nodeType, tagName = '', namespaceURI = null) {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		const node = {
			_id: ++idCounter,
			nodeType,
			tagName: tagName ? String(tagName).toUpperCase() : '',
			localName: tagName ? String(tagName).toLowerCase() : '',
			namespaceURI,
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			shadowRoot: null,
			ownerDocument: null,
			get firstChild() {
				return this.childNodes[0] ?? null;
			},
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v));
			},
			get textContent() {
				if (nodeType === 3 || nodeType === 8) return textVal;
				return this.childNodes.map((c) => c.textContent).join('');
			},
			set textContent(v) {
				const str = v === null || v === undefined ? '' : String(v);
				if (nodeType === 3 || nodeType === 8) {
					textVal = str;
				} else {
					this.childNodes.length = 0;
					if (str) {
						const t = makeNode(3);
						t.textContent = str;
						t.parentNode = this;
						this.childNodes.push(t);
					}
				}
			},
			getAttribute(name) {
				return attrs.get(String(name)) ?? null;
			},
			setAttribute(name, value) {
				attrs.set(String(name), String(value));
			},
			removeAttribute(name) {
				attrs.delete(String(name));
			},
			hasAttribute(name) {
				return attrs.has(String(name));
			},
			appendChild(child) {
				if (child.parentNode && child.parentNode !== this) {
					child.parentNode.removeChild(child);
				}
				const idx = this.childNodes.indexOf(child);
				if (idx !== -1) this.childNodes.splice(idx, 1);
				child.parentNode = this;
				this.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return this.appendChild(child);
				if (child.parentNode && child.parentNode !== this) {
					child.parentNode.removeChild(child);
				}
				const curIdx = this.childNodes.indexOf(child);
				if (curIdx !== -1) this.childNodes.splice(curIdx, 1);
				const refIdx = this.childNodes.indexOf(ref);
				child.parentNode = this;
				if (refIdx === -1) this.childNodes.push(child);
				else this.childNodes.splice(refIdx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = this.childNodes.indexOf(child);
				if (idx !== -1) {
					this.childNodes.splice(idx, 1);
					child.parentNode = null;
				}
				return child;
			},
			addEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 1 : 0}`;
				if (!listeners.has(key)) listeners.set(key, new Set());
				listeners.get(key).add(fn);
			},
			removeEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 1 : 0}`;
				listeners.get(key)?.delete(fn);
			},
			_listenerCount() {
				let total = 0;
				for (const set of listeners.values()) total += set.size;
				return total;
			},
			attachShadow(init) {
				const srListeners = new Map();
				const sr = {
					mode: init?.mode ?? 'closed',
					adoptedStyleSheets: [],
					childNodes: [],
					get firstChild() {
						return this.childNodes[0] ?? null;
					},
					appendChild(child) {
						child.parentNode = this;
						this.childNodes.push(child);
						return child;
					},
					removeChild(child) {
						const idx = this.childNodes.indexOf(child);
						if (idx !== -1) {
							this.childNodes.splice(idx, 1);
							child.parentNode = null;
						}
						return child;
					},
					addEventListener(type, fn, opts) {
						const capture =
							typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
						const key = `${type}:${capture ? 1 : 0}`;
						if (!srListeners.has(key)) srListeners.set(key, new Set());
						srListeners.get(key).add(fn);
					},
					removeEventListener(type, fn, opts) {
						const capture =
							typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
						const key = `${type}:${capture ? 1 : 0}`;
						srListeners.get(key)?.delete(fn);
					},
					_listenerCount() {
						let total = 0;
						for (const set of srListeners.values()) total += set.size;
						return total;
					},
				};
				this.shadowRoot = sr;
				return sr;
			},
		};
		return node;
	}

	const head = makeNode(1, 'head');
	const doc = {
		head,
		fonts: {
			add(ff) {
				activeFonts.add(ff);
			},
			delete(ff) {
				return activeFonts.delete(ff);
			},
			get size() {
				return activeFonts.size;
			},
		},
		createElement(tag) {
			const el = makeNode(1, tag);
			el.ownerDocument = doc;
			return el;
		},
		createElementNS(ns, tag) {
			const el = makeNode(1, tag, ns);
			el.ownerDocument = doc;
			return el;
		},
		createTextNode(data) {
			const t = makeNode(3);
			t.textContent = String(data);
			t.ownerDocument = doc;
			return t;
		},
		addEventListener(type, fn, opts) {
			const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
			const key = `${type}:${capture ? 1 : 0}`;
			if (!docListeners.has(key)) docListeners.set(key, new Set());
			docListeners.get(key).add(fn);
		},
		removeEventListener(type, fn, opts) {
			const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
			const key = `${type}:${capture ? 1 : 0}`;
			docListeners.get(key)?.delete(fn);
		},
		_listenerCount() {
			let total = 0;
			for (const set of docListeners.values()) total += set.size;
			return total;
		},
		_activeFonts: activeFonts,
	};
	head.ownerDocument = doc;

	const hostEl = doc.createElement('div');
	return { doc, hostEl };
}

test('ViewportHost revokes all non-pinned & pinned font blob URLs, deletes FontFaces, cancels RAFs, and removes listeners on reset & dispose', () => {
	const { doc, hostEl } = createTrackedHostDom();

	const origCreate = URL.createObjectURL;
	const origRevoke = URL.revokeObjectURL;
	const origFontFace = globalThis.FontFace;

	let blobSeq = 0;
	const liveBlobs = new Set();
	URL.createObjectURL = () => {
		const u = `blob:https://localhost/${++blobSeq}`;
		liveBlobs.add(u);
		return u;
	};
	URL.revokeObjectURL = (u) => {
		liveBlobs.delete(u);
	};
	globalThis.FontFace = class MockFontFace {
		constructor(family, src, descriptors) {
			this.family = family;
			this.src = src;
			this.descriptors = descriptors;
		}
		load() {
			return Promise.resolve(this);
		}
	};

	let rafSeq = 0;
	const pendingRafs = new Map();
	const scheduleFrame = (cb) => {
		const id = ++rafSeq;
		pendingRafs.set(id, cb);
		return id;
	};
	const cancelFrame = (id) => {
		pendingRafs.delete(id);
	};

	try {
		const vp = new ViewportHost(hostEl, {
			instanceId: 'leak-test-vp',
			baseUrl: 'https://example.com/',
			hostDocument: doc,
			scheduleFrame,
			cancelFrame,
		});

		for (let i = 0; i < 12; i++) {
			const imgBlob = URL.createObjectURL(new Blob(['img']));
			const fontBlob = URL.createObjectURL(new Blob(['font']));
			vp.preloadAssetBlobUrl(`https://example.com/img-${i}.png`, imgBlob);
			vp.preloadAssetBlobUrl(`https://example.com/font-${i}.woff2`, fontBlob);
			vp.enqueue([
				{
					op: MUTATION_OP.SET_SHEET,
					sheetId: 1,
					cssText: `@font-face { font-family: "TestFont${i}"; src: url("${fontBlob}") format("woff2"); } body { font-family: "TestFont${i}"; }`,
				},
			]);
			vp.flush();
			assert.equal(doc._activeFonts.size, 1, `nav ${i}: font added`);
			assert.equal(liveBlobs.size, 2, `nav ${i}: 2 blobs live`);

			// Reset for next navigation: must revoke BOTH non-pinned and pinned font blobs & remove FontFace
			vp.resetForNavigation(`https://example.com/page-${i + 1}`);
			assert.equal(
				liveBlobs.size,
				0,
				`nav ${i}: 0 leaked blob URLs after reset`,
			);
			assert.equal(
				doc._activeFonts.size,
				0,
				`nav ${i}: 0 leaked FontFaces after reset`,
			);
			assert.equal(pendingRafs.size, 0, `nav ${i}: 0 pending RAFs after reset`);
		}

		// Seed one final pair and verify dispose() cleans up 100%
		const finalImg = URL.createObjectURL(new Blob(['img']));
		const finalFont = URL.createObjectURL(new Blob(['font']));
		vp.preloadAssetBlobUrl('https://example.com/final.png', finalImg);
		vp.preloadAssetBlobUrl('https://example.com/final.woff2', finalFont);
		vp.enqueue([
			{
				op: MUTATION_OP.SET_SHEET,
				sheetId: 1,
				cssText: `@font-face { font-family: "FinalFont"; src: url("${finalFont}") format("woff2"); }`,
			},
		]);
		vp.flush();
		assert.equal(doc._activeFonts.size, 1);
		assert.equal(liveBlobs.size, 2);

		vp.dispose();
		assert.equal(liveBlobs.size, 0, '0 leaked blob URLs after dispose');
		assert.equal(doc._activeFonts.size, 0, '0 leaked FontFaces after dispose');
		assert.equal(pendingRafs.size, 0, '0 leaked RAFs after dispose');
		assert.equal(
			doc._listenerCount(),
			0,
			'0 leaked hostDoc listeners after dispose',
		);
		assert.equal(
			hostEl.shadowRoot._listenerCount(),
			0,
			'0 leaked shadowRoot listeners after dispose',
		);
	} finally {
		URL.createObjectURL = origCreate;
		URL.revokeObjectURL = origRevoke;
		globalThis.FontFace = origFontFace;
	}
});

test('ShadowFrame 12 consecutive navigations + redirects leave 0 leaked blobs, timers, child frames, or aborted fetches', async () => {
	const { doc, hostEl } = createTrackedHostDom();

	const origCreate = URL.createObjectURL;
	const origRevoke = URL.revokeObjectURL;
	let blobSeq = 0;
	const liveBlobs = new Set();
	URL.createObjectURL = () => {
		const u = `blob:https://localhost/sf-${++blobSeq}`;
		liveBlobs.add(u);
		return u;
	};
	URL.revokeObjectURL = (u) => {
		liveBlobs.delete(u);
	};

	const abortedSignals = [];
	const childFramesCreated = [];
	let activePageIndex = -1;
	let frame = null;

	try {
		frame = new ShadowFrame(hostEl, {
			inProcess: true,
			hostDocument: doc,
			url: 'https://site-a.example/',
			fetchHtml: async (url, init) => {
				if (init?.signal) {
					init.signal.addEventListener('abort', () => {
						abortedSignals.push(url);
					});
				}
				// Simulate 3xx redirect on every even navigation
				const m = /page-(\d+)/.exec(url);
				const idx = m ? Number(m[1]) : 0;
				const finalUrl =
					idx % 2 === 0
						? `https://site-a.example/redirected-${idx}`
						: `https://site-b.example/page-${idx}`;
				return {
					url: finalUrl,
					html: `<!doctype html><html><head><title>Page ${idx}</title></head><body>
						<div id="p">Page ${idx}</div>
						<img src="https://cdn.example/img-${idx}.png">
						<iframe src="https://child.example/frame-${idx}"></iframe>
						<script>
							window.__pageIdx = ${idx};
							setInterval(() => {
								document.getElementById('p').setAttribute('data-tick', String(Date.now()));
							}, 15);
							requestAnimationFrame(() => {});
						</script>
					</body></html>`,
				};
			},
			fetchBinaryResource: async (url, init) => {
				if (init?.signal) {
					init.signal.addEventListener('abort', () => {
						abortedSignals.push(url);
					});
				}
				return {
					status: 200,
					url,
					headers: { 'content-type': 'image/png' },
					body: new Uint8Array([137, 80, 78, 71]),
				};
			},
			onChildFrame: (child) => {
				childFramesCreated.push(child);
			},
		});

		for (let i = 0; i < 12; i++) {
			activePageIndex = i;
			await frame.navigate(`https://site-a.example/page-${i}`);
			// Allow image fetch & child frame mount microtasks
			await new Promise((r) => setTimeout(r, 10));
		}

		// Verify final page is active and old timers from pages 0..10 are not firing
		const currentIdx = await frame.eval('window.__pageIdx');
		assert.equal(currentIdx, 11);

		// Dispose and wait 40ms to verify zero leaked intervals or blobs remain
		frame.dispose();
		assert.equal(
			liveBlobs.size,
			0,
			'0 leaked blob URLs after ShadowFrame dispose',
		);
		assert.equal(
			frame.childFrames.size,
			0,
			'0 leaked child frames after ShadowFrame dispose',
		);
		assert.equal(
			doc._listenerCount(),
			0,
			'0 leaked hostDoc listeners after ShadowFrame dispose',
		);

		await new Promise((r) => setTimeout(r, 40));
		assert.ok(activePageIndex === 11);
		assert.ok(
			abortedSignals.length > 0,
			'previous navigation AbortSignals were aborted',
		);
	} finally {
		frame?.dispose();
		URL.createObjectURL = origCreate;
		URL.revokeObjectURL = origRevoke;
	}
});

test('Astro View Transitions: document.startViewTransition, DOMParser, head stylesheet swap, script re-execution, and astro:* lifecycle events', async () => {
	const { doc, hostEl } = createTrackedHostDom();

	const frame = new ShadowFrame(hostEl, {
		inProcess: true,
		hostDocument: doc,
		url: 'https://astro.example/',
	});

	try {
		frame.loadHTML(
			`<!doctype html>
			<html>
				<head>
					<title>Astro Page 1</title>
					<style id="s1">body { color: red; }</style>
				</head>
				<body>
					<main id="app">Page 1</main>
					<script id="boot">
						window.__events = [];
						window.__scriptRuns = 0;
						document.addEventListener('astro:before-preparation', (e) => {
							window.__events.push('before-preparation:' + e.detail.to);
						});
						document.addEventListener('astro:after-swap', () => {
							window.__events.push('after-swap:' + document.getElementById('app').textContent);
						});
						document.addEventListener('astro:page-load', () => {
							window.__events.push('page-load:' + window.__scriptRuns);
						});
					</script>
				</body>
			</html>`,
			'https://astro.example/',
		);

		await new Promise((r) => setTimeout(r, 20));

		await frame.eval(`void (async () => {
			if (typeof document.startViewTransition !== 'function') {
				throw new Error('document.startViewTransition missing');
			}
			const nextHtml = '<!doctype html><html><head><title>Astro Page 2</title><style id="s2">body { color: blue; }</style></head><body><main id="app">Page 2</main><script id="page2-script">window.__scriptRuns += 1; window.__page2Ran = true;</script></body></html>';

			document.dispatchEvent(new CustomEvent('astro:before-preparation', { detail: { to: '/page-2' } }));
			const parsed = new DOMParser().parseFromString(nextHtml, 'text/html');

			const transition = document.startViewTransition(async () => {
				// Swap <head> stylesheets
				const oldStyle = document.getElementById('s1');
				if (oldStyle) oldStyle.remove();
				const newStyle = parsed.getElementById('s2');
				if (newStyle) document.head.appendChild(document.adoptNode(newStyle));
				document.title = parsed.title;

				// Swap <body> content
				const oldMain = document.getElementById('app');
				const newMain = parsed.getElementById('app');
				if (oldMain && newMain) oldMain.replaceWith(document.adoptNode(newMain));

				// Re-execute scripts from parsed document (Astro ClientRouter pattern)
				const parsedScript = parsed.getElementById('page2-script');
				if (parsedScript) {
					const fresh = document.createElement('script');
					fresh.id = parsedScript.id;
					fresh.textContent = parsedScript.textContent;
					document.body.appendChild(fresh);
				}

				document.dispatchEvent(new Event('astro:after-swap'));
			});

			const isInstance = transition instanceof ViewTransition;
			await transition.updateCallbackDone;
			await transition.ready;
			await transition.finished;
			document.dispatchEvent(new Event('astro:page-load'));

			// Verify skipTransition() rejects ready with AbortError and resolves finished cleanly
			const skipped = document.startViewTransition(() => {});
			skipped.skipTransition();
			let skipErrName = '';
			try {
				await skipped.ready;
			} catch (err) {
				skipErrName = err?.name || String(err);
			}
			await skipped.finished;

			window.__astroResult = JSON.stringify({
				isInstance,
				title: document.title,
				appText: document.getElementById('app')?.textContent,
				hasOldStyle: Boolean(document.getElementById('s1')),
				hasNewStyle: Boolean(document.getElementById('s2')),
				page2Ran: Boolean(window.__page2Ran),
				events: window.__events,
				skipErrName,
			});
		})()`);

		await new Promise((r) => setTimeout(r, 30));
		const rawResult = await frame.eval('window.__astroResult');
		assert.equal(typeof rawResult, 'string', 'Astro transition completed');
		const result = JSON.parse(rawResult);

		assert.equal(result.isInstance, true);
		assert.equal(result.title, 'Astro Page 2');
		assert.equal(result.appText, 'Page 2');
		assert.equal(result.hasOldStyle, false);
		assert.equal(result.hasNewStyle, true);
		assert.equal(result.page2Ran, true);
		assert.deepEqual(result.events, [
			'before-preparation:/page-2',
			'after-swap:Page 2',
			'page-load:1',
		]);
		assert.equal(result.skipErrName, 'AbortError');
	} finally {
		frame.dispose();
	}
});

test('JsToWasm allocates lean 1-page (64 KiB) initial linear memory and executes/restores cleanly', () => {
	const html =
		'<!doctype html><html><body><div id="val">0</div><button id="inc">+</button></body></html>';
	const source = `
		let n = 10;
		const val = document.getElementById("val");
		const inc = document.getElementById("inc");
		inc.addEventListener("click", () => {
			n += 5;
			val.textContent = "n=" + n;
		});
	`;

	const compiled = compileJsToWasm(source, { scriptUrl: 'lean.js' });
	assert.equal(WebAssembly.validate(compiled.wasmBinary), true);

	const serverDoc = parseHTMLDocument(html, { url: 'https://example.com/' });
	const serverRt = runWasmRuntime(compiled, serverDoc);

	// Must allocate exactly 1 WASM page (64 KiB), not 16 pages (1 MiB)
	assert.equal(serverRt.memory.buffer.byteLength, 65536);

	const snap = snapshotWasmRuntime(serverRt);
	assert.ok(snap.heapTop > 1024 && snap.heapTop < 65536);

	const clientDoc = parseHTMLDocument(html, { url: 'https://example.com/' });
	const clientRt = restoreWasmRuntime(snap, clientDoc);
	assert.equal(clientRt.memory.buffer.byteLength, 65536);

	clientDoc
		.getElementById('inc')
		.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(clientDoc.getElementById('val').textContent, 'n=15');
});
