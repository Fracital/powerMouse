import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
	createShadowFrame,
	decodeMutationBatch,
	decodeWireFrame,
	MUTATION_OP,
	VdomWorkerRuntime,
	ViewportHost,
	WIRE_OP,
} from '../../dist/vdom.mjs';

function createMockHostDocument() {
	let idCounter = 0;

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
			namespaceURI,
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			shadowRoot: null,
			scrollTop: 0,
			scrollLeft: 0,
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
			setAttribute(name, value) {
				attrs.set(String(name).toLowerCase(), String(value));
			},
			removeAttribute(name) {
				attrs.delete(String(name).toLowerCase());
			},
			getAttribute(name) {
				const k = String(name).toLowerCase();
				return attrs.has(k) ? attrs.get(k) : null;
			},
			appendChild(child) {
				if (child.parentNode && child.parentNode !== this) {
					child.parentNode.removeChild(child);
				}
				child.parentNode = this;
				this.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (child.parentNode && child.parentNode !== this) {
					child.parentNode.removeChild(child);
				}
				child.parentNode = this;
				const idx = ref ? this.childNodes.indexOf(ref) : -1;
				if (idx === -1) this.childNodes.push(child);
				else this.childNodes.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = this.childNodes.indexOf(child);
				if (idx !== -1) this.childNodes.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			attachShadow(init) {
				const sr = makeNode(11, '#shadow-root');
				sr.mode = init?.mode ?? 'closed';
				sr.adoptedStyleSheets = [];
				this.shadowRoot = sr;
				return sr;
			},
			addEventListener(type, fn) {
				let set = listeners.get(type);
				if (!set) {
					set = new Set();
					listeners.set(type, set);
				}
				set.add(fn);
			},
			removeEventListener(type, fn) {
				listeners.get(type)?.delete(fn);
			},
			dispatchEvent(ev) {
				const set = listeners.get(ev.type);
				if (set) {
					for (const fn of set) fn(ev);
				}
				return true;
			},
		};
		return node;
	}

	const hostDoc = {
		createElement(tag) {
			const el = makeNode(1, tag);
			el.ownerDocument = hostDoc;
			return el;
		},
		createElementNS(ns, tag) {
			const el = makeNode(1, tag, ns);
			el.ownerDocument = hostDoc;
			return el;
		},
		createTextNode(text) {
			const n = makeNode(3);
			n.textContent = text;
			n.ownerDocument = hostDoc;
			return n;
		},
		createComment(text) {
			const n = makeNode(8);
			n.textContent = text;
			n.ownerDocument = hostDoc;
			return n;
		},
	};

	return hostDoc;
}

function findHostElementByNodeId(root, nodeId) {
	if (!root) return null;
	if (
		root.getAttribute &&
		root.getAttribute('data-stomp-id') === String(nodeId)
	) {
		return root;
	}
	for (const child of root.childNodes ?? []) {
		const hit = findHostElementByNodeId(child, nodeId);
		if (hit) return hit;
	}
	return null;
}

describe('Search, form submission, link navigation, stylesheet base URL, and blob cache', () => {
	test('Google Search: textarea[name="q"] Enter checks keyCode/which === 13 and calls form.submit() / requestSubmit()', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		const navigations = [];

		const frame = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://www.google.com/',
			onNavigate: (url, info) => {
				navigations.push({ url, info });
			},
		});

		await frame.loadHTML(
			`<!doctype html>
			<html><body>
				<form id="gsearch" action="/search" method="GET">
					<textarea id="qbox" name="q"></textarea>
					<input type="hidden" name="source" value="hp">
				</form>
				<script>
					window.__keyLog = [];
					const q = document.getElementById('qbox');
					const f = document.getElementById('gsearch');
					q.addEventListener('keydown', function(e) {
						window.__keyLog.push({
							key: e.key,
							keyCode: e.keyCode,
							which: e.which,
							charCode: e.charCode
						});
						if (e.keyCode === 13 || e.which === 13) {
							e.preventDefault();
							f.submit();
						}
					});
				</script>
			</body></html>`,
			'https://www.google.com/',
		);

		const qNodeId = await frame.eval(`document.getElementById('qbox').nodeId`);
		frame.forwardEventToWorker({
			type: 'input',
			nodeId: qNodeId,
			bubbles: true,
			cancelable: false,
			value: 'stomp virtual dom',
		});
		frame.forwardEventToWorker({
			type: 'keydown',
			nodeId: qNodeId,
			bubbles: true,
			cancelable: true,
			key: 'Enter',
			code: 'Enter',
		});

		const keyLog = JSON.parse(
			await frame.eval(`JSON.stringify(window.__keyLog)`),
		);
		assert.equal(keyLog.length, 1);
		assert.equal(keyLog[0].keyCode, 13);
		assert.equal(keyLog[0].which, 13);
		assert.equal(keyLog[0].charCode, 0);

		assert.equal(navigations.length, 1);
		assert.equal(
			navigations[0].url,
			'https://www.google.com/search?q=stomp+virtual+dom&source=hp',
		);
		assert.equal(navigations[0].info.method, 'GET');

		// Also verify requestSubmit() fires cancelable submit event and navigates when allowed.
		await frame.eval(`
			window.__submitEvents = 0;
			document.getElementById('qbox').value = 'via requestSubmit';
			document.getElementById('gsearch').addEventListener('submit', function() {
				window.__submitEvents += 1;
			});
			document.getElementById('gsearch').requestSubmit();
		`);

		assert.equal(await frame.eval(`window.__submitEvents`), 1);
		assert.equal(navigations.length, 2);
		assert.equal(
			navigations[1].url,
			'https://www.google.com/search?q=via+requestSubmit&source=hp',
		);

		frame.dispose();
	});

	test('Bing Search: Enter on <input id="sb_form_q"> dispatches trusted submit and navigates unless defaultPrevented', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		const navigations = [];

		const frame = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://www.bing.com/',
			onNavigate: (url, info) => {
				navigations.push({ url, info });
			},
		});

		await frame.loadHTML(
			`<!doctype html>
			<html><body>
				<form id="sb_form" action="/search" method="GET">
					<input id="sb_form_q" name="q" type="search" value="">
					<input type="hidden" name="form" value="QBLH">
				</form>
				<script>
					window.__submits = [];
					window.__blockSubmit = false;
					document.getElementById('sb_form').addEventListener('submit', function(e) {
						window.__submits.push({ trusted: e.isTrusted });
						if (window.__blockSubmit) e.preventDefault();
					});
				</script>
			</body></html>`,
			'https://www.bing.com/',
		);

		const inputNodeId = await frame.eval(
			`document.getElementById('sb_form_q').nodeId`,
		);
		frame.forwardEventToWorker({
			type: 'input',
			nodeId: inputNodeId,
			bubbles: true,
			cancelable: false,
			value: 'bing shadow search',
		});

		// Shift+Enter must not submit.
		frame.forwardEventToWorker({
			type: 'keydown',
			nodeId: inputNodeId,
			bubbles: true,
			cancelable: true,
			key: 'Enter',
			code: 'Enter',
			shiftKey: true,
		});
		assert.equal(navigations.length, 0);

		// Plain Enter dispatches trusted submit and emits GET navigation.
		frame.forwardEventToWorker({
			type: 'keydown',
			nodeId: inputNodeId,
			bubbles: true,
			cancelable: true,
			key: 'Enter',
			code: 'Enter',
		});
		assert.equal(navigations.length, 1);
		assert.equal(
			navigations[0].url,
			'https://www.bing.com/search?q=bing+shadow+search&form=QBLH',
		);
		const submits = JSON.parse(
			await frame.eval(`JSON.stringify(window.__submits)`),
		);
		assert.equal(submits.length, 1);
		assert.equal(submits[0].trusted, true);

		// Cancelling submit prevents navigation.
		await frame.eval(`window.__blockSubmit = true;`);
		frame.forwardEventToWorker({
			type: 'keydown',
			nodeId: inputNodeId,
			bubbles: true,
			cancelable: true,
			key: 'Enter',
			code: 'Enter',
		});
		assert.equal(navigations.length, 1);

		frame.dispose();
	});

	test('collectFormParams reads live .value/.checked, respects disabled/fieldset, and builds POST body', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		const navigations = [];

		const frame = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://shop.example/checkout',
			onNavigate: (url, info) => {
				navigations.push({ url, info });
			},
		});

		await frame.loadHTML(
			`<!doctype html>
			<html><body>
				<form id="f" action="/submit" method="POST">
					<input id="txt" name="user" value="initial">
					<textarea id="note" name="note">old note</textarea>
					<select id="sel" name="plan">
						<option value="free">Free</option>
						<option value="pro">Pro</option>
					</select>
					<select id="tags" name="tag" multiple>
						<option value="a" selected>A</option>
						<option value="b">B</option>
						<option value="c" selected>C</option>
					</select>
					<input id="cb1" type="checkbox" name="agree">
					<input id="cb2" type="checkbox" name="skipme" checked>
					<input id="dis" name="ignored" value="nope" disabled>
					<fieldset disabled>
						<input name="fs_ignored" value="nope2">
					</fieldset>
				</form>
				<script>
					document.getElementById('txt').value = 'alice';
					document.getElementById('note').value = 'updated note';
					document.getElementById('sel').value = 'pro';
					document.getElementById('cb1').checked = true;
					document.getElementById('cb2').checked = false;
					document.getElementById('f').submit();
				</script>
			</body></html>`,
			'https://shop.example/checkout',
		);

		assert.equal(navigations.length, 1);
		assert.equal(navigations[0].url, 'https://shop.example/submit');
		assert.equal(navigations[0].info.method, 'POST');
		assert.equal(
			navigations[0].info.contentType,
			'application/x-www-form-urlencoded',
		);
		const parsed = new URLSearchParams(navigations[0].info.body);
		assert.equal(parsed.get('user'), 'alice');
		assert.equal(parsed.get('note'), 'updated note');
		assert.equal(parsed.get('plan'), 'pro');
		assert.deepEqual(parsed.getAll('tag'), ['a', 'c']);
		assert.equal(parsed.get('agree'), 'on');
		assert.equal(parsed.get('skipme'), null);
		assert.equal(parsed.get('ignored'), null);
		assert.equal(parsed.get('fs_ignored'), null);

		frame.dispose();
	});

	test('auxclick (button 1), ctrl/meta+click, and target="_blank" open via onOpen; same-document #hash dispatches hashchange', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		const navigations = [];
		const opens = [];

		const frame = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://docs.example/guide?v=1',
			onNavigate: (url, info) => {
				navigations.push({ url, info });
			},
			onOpen: (req) => {
				opens.push(req);
			},
		});

		await frame.loadHTML(
			`<!doctype html>
			<html><body>
				<a id="ext" href="/next">Next</a>
				<a id="blank" href="/blank-page" target="_blank">Blank</a>
				<a id="sec" href="#section-2">Section 2</a>
				<script>
					window.__hashes = [];
					window.addEventListener('hashchange', function(e) {
						window.__hashes.push({ oldURL: e.oldURL, newURL: e.newURL });
					});
				</script>
			</body></html>`,
			'https://docs.example/guide?v=1',
		);

		const extId = await frame.eval(`document.getElementById('ext').nodeId`);
		const blankId = await frame.eval(`document.getElementById('blank').nodeId`);
		const secId = await frame.eval(`document.getElementById('sec').nodeId`);

		// Middle-click (auxclick button === 1) opens new tab via onOpen.
		frame.forwardEventToWorker({
			type: 'auxclick',
			nodeId: extId,
			bubbles: true,
			cancelable: true,
			button: 1,
		});
		// Ctrl+click opens new tab via onOpen.
		frame.forwardEventToWorker({
			type: 'click',
			nodeId: extId,
			bubbles: true,
			cancelable: true,
			ctrlKey: true,
		});
		// Meta+click opens new tab via onOpen.
		frame.forwardEventToWorker({
			type: 'click',
			nodeId: extId,
			bubbles: true,
			cancelable: true,
			metaKey: true,
		});
		// Normal click on target="_blank" opens new tab via onOpen.
		frame.forwardEventToWorker({
			type: 'click',
			nodeId: blankId,
			bubbles: true,
			cancelable: true,
		});

		assert.equal(navigations.length, 0);
		assert.equal(opens.length, 4);
		assert.equal(opens[0].url, 'https://docs.example/next');
		assert.equal(opens[0].target, '_blank');
		assert.equal(opens[1].url, 'https://docs.example/next');
		assert.equal(opens[2].url, 'https://docs.example/next');
		assert.equal(opens[3].url, 'https://docs.example/blank-page');
		assert.equal(opens[3].target, '_blank');

		// Same-document #hash click updates location.hash and fires hashchange without full reload.
		frame.forwardEventToWorker({
			type: 'click',
			nodeId: secId,
			bubbles: true,
			cancelable: true,
		});

		assert.equal(navigations.length, 0);
		assert.equal(await frame.eval(`location.hash`), '#section-2');
		const hashes = JSON.parse(
			await frame.eval(`JSON.stringify(window.__hashes)`),
		);
		assert.equal(hashes.length, 1);
		assert.equal(hashes[0].oldURL, 'https://docs.example/guide?v=1');
		assert.equal(hashes[0].newURL, 'https://docs.example/guide?v=1#section-2');

		// Normal click on regular link still navigates in current tab.
		frame.forwardEventToWorker({
			type: 'click',
			nodeId: extId,
			bubbles: true,
			cancelable: true,
		});
		assert.equal(navigations.length, 1);
		assert.equal(navigations[0].url, 'https://docs.example/next');

		frame.dispose();
	});

	test('external <link rel="stylesheet"> prepends /*@vdom-base:...*/ before SET_SHEET', async () => {
		const sheetPayloads = [];
		const runtime = new VdomWorkerRuntime(
			(msg) => {
				try {
					const frame = decodeWireFrame(msg);
					if (
						frame.opcode === WIRE_OP.MUTATIONS &&
						frame.payload instanceof Uint8Array
					) {
						const cmds = decodeMutationBatch(frame.payload);
						for (const cmd of cmds) {
							if (cmd.op === MUTATION_OP.SET_SHEET) {
								sheetPayloads.push(cmd.cssText);
							}
						}
					}
				} catch {
					// Ignore non-wire frames.
				}
			},
			{
				fetchResource: async (url) => {
					if (url === 'https://r.bing.com/rp/main.css') {
						return '.icon { background: url(icons/search.svg); }';
					}
					return '';
				},
			},
		);

		runtime.handleMessage({
			type: 'INIT',
			tabId: 'sheet-test',
			url: 'https://www.bing.com/',
			origin: 'https://www.bing.com',
		});
		runtime.handleMessage({
			type: 'LOAD_HTML',
			url: 'https://www.bing.com/',
			html: `<!doctype html><html><head><link rel="stylesheet" href="https://r.bing.com/rp/main.css"></head><body></body></html>`,
		});

		await new Promise((r) => setTimeout(r, 20));
		assert.equal(sheetPayloads.length, 1);
		assert.ok(
			sheetPayloads[0].startsWith(
				'/*@vdom-base:https://r.bing.com/rp/main.css*/\n',
			),
			`expected @vdom-base header, got: ${sheetPayloads[0]}`,
		);
		assert.ok(sheetPayloads[0].includes('url(icons/search.svg)'));

		runtime.dispose();
	});

	test('ShadowFrame loadAssetBlobUrl evicts failed fetches so retries succeed', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		let attempts = 0;

		const origCreateObjectURL = URL.createObjectURL;
		const origRevokeObjectURL = URL.revokeObjectURL;
		let blobSeq = 0;
		URL.createObjectURL = () => `blob:stomp-test-${++blobSeq}`;
		URL.revokeObjectURL = () => {};

		try {
			const frame = createShadowFrame(container, {
				inProcess: true,
				hostDocument: hostDoc,
				url: 'https://cdn.example/page',
				fetchBinaryResource: async (url) => {
					attempts += 1;
					if (attempts === 1) {
						return {
							status: 503,
							statusText: 'Service Unavailable',
							url,
							headers: {},
							body: new Uint8Array(0),
						};
					}
					if (attempts === 2) {
						throw new Error('transient network error');
					}
					return {
						status: 200,
						statusText: 'OK',
						url,
						headers: { 'content-type': 'image/png' },
						body: new Uint8Array([137, 80, 78, 71]),
					};
				},
			});

			const first = await frame.loadAssetBlobUrl(
				'https://cdn.example/logo.png',
			);
			assert.equal(first, null);

			const second = await frame.loadAssetBlobUrl(
				'https://cdn.example/logo.png',
			);
			assert.equal(second, null);

			const third = await frame.loadAssetBlobUrl(
				'https://cdn.example/logo.png',
			);
			assert.equal(third, 'blob:stomp-test-1');
			assert.equal(attempts, 3);

			// Subsequent call hits cache without another fetch.
			const fourth = await frame.loadAssetBlobUrl(
				'https://cdn.example/logo.png',
			);
			assert.equal(fourth, 'blob:stomp-test-1');
			assert.equal(attempts, 3);

			// Keep findHostElementByNodeId referenced for sanity.
			assert.equal(findHostElementByNodeId(container, 99999), null);

			frame.dispose();
		} finally {
			URL.createObjectURL = origCreateObjectURL;
			URL.revokeObjectURL = origRevokeObjectURL;
		}
	});

	test('Bing wallpaper: new Image() fetches binary, sets naturalWidth/Height, fires onload, and paints .img_cont background-image', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		const origCreateObjectURL = URL.createObjectURL;
		const origRevokeObjectURL = URL.revokeObjectURL;
		let blobSeq = 0;
		URL.createObjectURL = () => `blob:stomp-bing-${++blobSeq}`;
		URL.revokeObjectURL = () => {};

		// Minimal PNG header (1920x1080 IHDR).
		const png1920x1080 = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
			0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x07, 0x80, 0x00, 0x00, 0x04, 0x38,
		]);
		const fetchedUrls = [];

		try {
			const frame = createShadowFrame(container, {
				inProcess: true,
				hostDocument: hostDoc,
				url: 'https://www.bing.com/',
				fetchBinaryResource: async (url) => {
					fetchedUrls.push(url);
					return {
						status: 200,
						statusText: 'OK',
						url,
						headers: { 'content-type': 'image/png' },
						body: png1920x1080,
					};
				},
			});

			await frame.loadHTML(
				`<!doctype html>
				<html><body>
					<div id="bg" class="img_cont"></div>
					<script>
						window.__imgState = null;
						const img = new Image();
						img.onload = function() {
							window.__imgState = {
								complete: img.complete,
								naturalWidth: img.naturalWidth,
								naturalHeight: img.naturalHeight,
								src: img.src,
							};
							document.getElementById('bg').style.backgroundImage =
								'url("' + img.src + '")';
						};
						img.src = '/th?id=OHR.TestWallpaper.png';
					</script>
				</body></html>`,
				'https://www.bing.com/',
			);

			await new Promise((r) => setTimeout(r, 40));

			const state = JSON.parse(
				await frame.eval(`JSON.stringify(window.__imgState)`),
			);
			assert.ok(state, 'expected img.onload to run');
			assert.equal(state.complete, true);
			assert.equal(state.naturalWidth, 1920);
			assert.equal(state.naturalHeight, 1080);
			assert.equal(
				state.src,
				'https://www.bing.com/th?id=OHR.TestWallpaper.png',
			);
			assert.ok(
				fetchedUrls.includes(
					'https://www.bing.com/th?id=OHR.TestWallpaper.png',
				),
			);

			// Verify async mutation flushed to host ShadowRoot and resolved blob URL.
			frame.viewport.flush();
			await new Promise((r) => setTimeout(r, 20));
			const findByIdAttr = (root, id) => {
				if (!root) return null;
				if (root.getAttribute && root.getAttribute('id') === id) return root;
				for (const ch of root.childNodes ?? []) {
					const hit = findByIdAttr(ch, id);
					if (hit) return hit;
				}
				return null;
			};
			const bgEl = findByIdAttr(container.shadowRoot, 'bg');
			assert.ok(bgEl, 'expected .img_cont element in shadow root');
			const hostBg =
				bgEl.style.getPropertyValue('background-image') ||
				bgEl.getAttribute('style') ||
				'';
			assert.ok(
				hostBg.includes('blob:stomp-bing-'),
				`expected resolved blob URL in background-image, got: ${hostBg}`,
			);

			frame.dispose();
		} finally {
			URL.createObjectURL = origCreateObjectURL;
			URL.revokeObjectURL = origRevokeObjectURL;
		}
	});

	test('Google & Bing search <textarea> Enter submits form natively without guest JS handler, while Shift+Enter and multiline textarea do not', async () => {
		const hostDoc = createMockHostDocument();
		const container = hostDoc.createElement('div');
		const navigations = [];

		const frame = createShadowFrame(container, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://www.bing.com/',
			onNavigate: (url, info) => {
				navigations.push({ url, info });
			},
		});

		await frame.loadHTML(
			`<!doctype html>
			<html><body>
				<form id="sb_form" action="/search" method="GET">
					<textarea id="sb_form_q" name="q" enterkeyhint="search"></textarea>
				</form>
				<form id="notes_form" action="/save" method="GET">
					<textarea id="notes" name="notes" rows="4"></textarea>
				</form>
				<script>
					window.__submits = 0;
					document.getElementById('sb_form').addEventListener('submit', function(e) {
						if (e.isTrusted) window.__submits += 1;
					});
				</script>
			</body></html>`,
			'https://www.bing.com/',
		);

		const qNodeId = await frame.eval(
			`document.getElementById('sb_form_q').nodeId`,
		);
		const notesNodeId = await frame.eval(
			`document.getElementById('notes').nodeId`,
		);

		// Shift+Enter in search textarea must not submit.
		frame.forwardEventToWorker({
			type: 'keydown',
			nodeId: qNodeId,
			bubbles: true,
			cancelable: true,
			key: 'Enter',
			code: 'Enter',
			keyCode: 13,
			which: 13,
			shiftKey: true,
			value: 'webassembly',
		});
		assert.equal(navigations.length, 0);

		// Plain Enter in multiline textarea must not submit.
		frame.forwardEventToWorker({
			type: 'keydown',
			nodeId: notesNodeId,
			bubbles: true,
			cancelable: true,
			key: 'Enter',
			code: 'Enter',
			keyCode: 13,
			which: 13,
			value: 'line one',
		});
		assert.equal(navigations.length, 0);

		// Plain Enter in search textarea syncs value, dispatches trusted submit, and navigates.
		frame.forwardEventToWorker({
			type: 'keydown',
			nodeId: qNodeId,
			bubbles: true,
			cancelable: true,
			key: 'Enter',
			code: 'Enter',
			keyCode: 13,
			which: 13,
			value: 'webassembly',
		});
		assert.equal(await frame.eval(`window.__submits`), 1);
		assert.equal(navigations.length, 1);
		assert.equal(
			navigations[0].url,
			'https://www.bing.com/search?q=webassembly',
		);

		frame.dispose();
	});

	test('Render-blocking CSS paint gate hides rootEl until stylesheets load or safety timeout fires', async () => {
		const hostDoc = createMockHostDocument();
		const hostEl = hostDoc.createElement('div');
		const viewport = new ViewportHost(hostEl, {
			instanceId: 'gate-unit',
			hostDocument: hostDoc,
			baseUrl: 'https://example.com/',
		});
		const rootEl = hostEl.shadowRoot.firstChild?.firstChild;

		// Manual setRenderBlocked(true) hides rootEl and setRenderBlocked(false) reveals it.
		viewport.setRenderBlocked(true, 500);
		assert.equal(viewport.isRenderBlocked, true);
		assert.equal(rootEl.style.getPropertyValue('visibility'), 'hidden');
		viewport.setRenderBlocked(false);
		assert.equal(viewport.isRenderBlocked, false);
		assert.equal(rootEl.style.getPropertyValue('visibility'), '');

		// Safety timeout automatically reveals rootEl if unblocking never arrives.
		viewport.setRenderBlocked(true, 30);
		assert.equal(rootEl.style.getPropertyValue('visibility'), 'hidden');
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(viewport.isRenderBlocked, false);
		assert.equal(rootEl.style.getPropertyValue('visibility'), '');
		viewport.dispose();

		// End-to-end ShadowFrame: holds paint while <link rel="stylesheet"> is pending, reveals after load.
		const frameContainer = hostDoc.createElement('div');
		let resolveCss;
		const cssPromise = new Promise((r) => {
			resolveCss = r;
		});
		const frame = createShadowFrame(frameContainer, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://example.com/',
			fetchResource: async () => cssPromise,
		});

		await frame.loadHTML(
			`<!doctype html>
			<html><head><link rel="stylesheet" href="/app.css"></head>
			<body><svg width="24" height="24"></svg></body></html>`,
			'https://example.com/',
		);

		const frameRoot = frameContainer.shadowRoot.firstChild?.firstChild;
		assert.equal(frame.viewport.isRenderBlocked, true);
		assert.equal(frameRoot.style.getPropertyValue('visibility'), 'hidden');

		resolveCss('svg { width: 24px; height: 24px; }');
		await new Promise((r) => setTimeout(r, 30));

		assert.equal(frame.viewport.isRenderBlocked, false);
		assert.equal(frameRoot.style.getPropertyValue('visibility'), '');
		frame.dispose();
	});
});
