import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const { MUTATION_OP, ViewportHost, WorkerPool } =
	await import('../../dist/vdom.mjs');

async function loadUnifiedBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag, setDocumentDialogModalHook } from './src/vdom/mdnHtmlElements.ts';
				export { matchesSelector } from './src/vdom/SelectorEngine.ts';
				export { default as Cookies } from './src/server/Cookies.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

const {
	VirtualDocument,
	VirtualEvent,
	setDocumentPopoverHook,
	createHtmlElementForTag,
	setDocumentDialogModalHook,
	matchesSelector,
	Cookies,
} = await loadUnifiedBundle();

function makeMockHostEnv() {
	const makeEl = (tag) => {
		const attrs = new Map();
		const listeners = new Map();
		const el = {
			nodeType: 1,
			tagName: tag.toUpperCase(),
			localName: tag.toLowerCase(),
			parentNode: null,
			children: [],
			childNodes: [],
			textContent: '',
			style: {
				cssText: '',
				setProperty(k, v) {
					this[k] = v;
				},
				removeProperty(k) {
					delete this[k];
				},
			},
			classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
			setAttribute(k, v) {
				attrs.set(k.toLowerCase(), String(v));
			},
			getAttribute(k) {
				return attrs.has(k.toLowerCase()) ? attrs.get(k.toLowerCase()) : null;
			},
			hasAttribute(k) {
				return attrs.has(k.toLowerCase());
			},
			removeAttribute(k) {
				attrs.delete(k.toLowerCase());
			},
			setAttributeNS(_ns, k, v) {
				attrs.set(String(k).toLowerCase(), String(v));
			},
			removeAttributeNS(_ns, k) {
				attrs.delete(String(k).toLowerCase());
			},
			appendChild(child) {
				if (child.parentNode && child.parentNode !== el) {
					const idx = child.parentNode.childNodes.indexOf(child);
					if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
					const cIdx = child.parentNode.children.indexOf(child);
					if (cIdx >= 0) child.parentNode.children.splice(cIdx, 1);
				}
				child.parentNode = el;
				if (!el.childNodes.includes(child)) el.childNodes.push(child);
				if (child.nodeType === 1 && !el.children.includes(child)) {
					el.children.push(child);
				}
				return child;
			},
			insertBefore(child) {
				return el.appendChild(child);
			},
			removeChild(child) {
				const idx = el.childNodes.indexOf(child);
				if (idx >= 0) el.childNodes.splice(idx, 1);
				const cIdx = el.children.indexOf(child);
				if (cIdx >= 0) el.children.splice(cIdx, 1);
				child.parentNode = null;
				return child;
			},
			addEventListener(type, fn) {
				if (!listeners.has(type)) listeners.set(type, []);
				listeners.get(type).push(fn);
			},
			removeEventListener(type, fn) {
				const list = listeners.get(type);
				if (!list) return;
				const idx = list.indexOf(fn);
				if (idx >= 0) list.splice(idx, 1);
			},
			getBoundingClientRect() {
				return {
					x: 0,
					y: 0,
					left: 0,
					top: 0,
					right: 100,
					bottom: 100,
					width: 100,
					height: 100,
				};
			},
			contains(other) {
				let cur = other;
				while (cur) {
					if (cur === el) return true;
					cur = cur.parentNode;
				}
				return false;
			},
			focus() {},
			blur() {},
		};
		return el;
	};
	const shadowRoot = makeEl('#shadow-root');
	shadowRoot.nodeType = 11;
	shadowRoot.adoptedStyleSheets = [];
	const head = makeEl('head');
	const hostDoc = {
		head,
		body: makeEl('body'),
		documentElement: makeEl('html'),
		createElement: (tag) => makeEl(tag),
		createElementNS: (_ns, tag) => makeEl(tag),
		createTextNode: (text) => ({
			nodeType: 3,
			textContent: String(text),
			parentNode: null,
		}),
		createComment: (text) => ({
			nodeType: 8,
			textContent: String(text),
			parentNode: null,
		}),
		addEventListener() {},
		removeEventListener() {},
	};
	const hostEl = makeEl('div');
	hostEl.attachShadow = () => {
		hostEl.shadowRoot = shadowRoot;
		return shadowRoot;
	};
	return { hostDoc, hostEl, shadowRoot, head };
}

function makeDoc() {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return doc;
}

test('VirtualEvent handles getter-only currentTarget and isolates throwing listeners', () => {
	const doc = makeDoc();
	const btn = createHtmlElementForTag(doc, 'button');
	doc.body.appendChild(btn);

	const calls = [];
	btn.addEventListener('click', () => {
		calls.push('throwing');
		throw new Error('boom');
	});
	btn.addEventListener('click', () => {
		calls.push('sibling');
	});

	const ev = new VirtualEvent('click', { bubbles: true, cancelable: true });
	Object.defineProperty(ev, 'currentTarget', {
		get() {
			return null;
		},
		enumerable: true,
		configurable: false,
	});

	const origErr = console.error;
	console.error = () => {};
	try {
		assert.doesNotThrow(() => btn.dispatchEvent(ev));
	} finally {
		console.error = origErr;
	}
	assert.deepEqual(calls, ['throwing', 'sibling']);
});

test('Popover & Dialog modal hooks fire and SelectorEngine supports modern pseudo-classes', () => {
	const doc = makeDoc();
	const popoverCalls = [];
	const dialogCalls = [];
	setDocumentPopoverHook(doc, (el, open) =>
		popoverCalls.push([el.tagName, open]),
	);
	setDocumentDialogModalHook(doc, (el, modal) =>
		dialogCalls.push([el.tagName, modal]),
	);

	const pop = createHtmlElementForTag(doc, 'div');
	pop.setAttribute('popover', 'auto');
	doc.body.appendChild(pop);
	pop.showPopover();
	assert.equal(matchesSelector(pop, ':popover-open'), true);
	assert.equal(matchesSelector(pop, ':open'), true);
	pop.hidePopover();
	assert.equal(matchesSelector(pop, ':popover-open'), false);
	assert.deepEqual(popoverCalls, [
		['DIV', true],
		['DIV', false],
	]);

	const dlg = createHtmlElementForTag(doc, 'dialog');
	doc.body.appendChild(dlg);
	dlg.showModal();
	assert.equal(matchesSelector(dlg, ':modal'), true);
	dlg.close();
	assert.equal(matchesSelector(dlg, ':modal'), false);
	assert.deepEqual(dialogCalls, [
		['DIALOG', true],
		['DIALOG', false],
	]);

	const wrap = createHtmlElementForTag(doc, 'section');
	const p1 = createHtmlElementForTag(doc, 'p');
	const span = createHtmlElementForTag(doc, 'span');
	const p2 = createHtmlElementForTag(doc, 'p');
	const inp = createHtmlElementForTag(doc, 'input');
	wrap.appendChild(p1);
	wrap.appendChild(span);
	wrap.appendChild(p2);
	wrap.appendChild(inp);
	doc.body.appendChild(wrap);
	inp.checked = true;
	inp.focus();

	assert.equal(matchesSelector(p1, ':scope > p', wrap), true);
	assert.equal(matchesSelector(p2, 'p:nth-of-type(2)'), true);
	assert.equal(matchesSelector(p1, 'p:nth-last-of-type(2)'), true);
	assert.equal(matchesSelector(inp, ':checked'), true);
	assert.equal(matchesSelector(inp, ':focus'), true);
	assert.equal(matchesSelector(wrap, ':focus-within'), true);
});

test('ViewportHost ignores foreign blob: src on <video>, preserves SVG #fragment, and caps non-SAB layout reads', async () => {
	const env = makeMockHostEnv();
	const fetched = [];
	let rectCalls = 0;
	const vp = new ViewportHost(env.hostEl, {
		instanceId: 'vp-wave3',
		hostDocument: env.hostDoc,
		baseUrl: 'https://www.youtube.com/',
		loadAssetBlobUrl: async (url) => {
			fetched.push(url);
			return `blob:https://host.test/${fetched.length}`;
		},
	});

	vp.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'video' },
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 1,
			name: 'src',
			value: 'blob:https://www.youtube.com/fake-worker-blob',
		},
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'svg' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'use' },
		{
			op: MUTATION_OP.SET_ATTR,
			nodeId: 3,
			name: 'href',
			value: 'https://cdn.example.test/icons.svg#play',
		},
		{ op: MUTATION_OP.APPEND, parentId: 2, childId: 3 },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 2 },
	]);
	vp.flush();
	await new Promise((r) => setTimeout(r, 20));
	vp.flush();

	const containerEl = env.shadowRoot.children.find((el) => el.tagName === 'DIV');
	const rootEl = containerEl.children.find((el) => el.tagName === 'DIV');
	const videoEl = rootEl.children.find((el) => el.tagName === 'VIDEO');
	assert.equal(
		videoEl.getAttribute('src'),
		null,
		'Foreign worker blob: URL must not be written to host <video src>',
	);

	const svgEl = rootEl.children.find((el) => el.tagName === 'SVG');
	const useEl = svgEl.children.find((el) => el.tagName === 'USE');
	assert.ok(fetched.includes('https://cdn.example.test/icons.svg'));
	assert.ok(
		(useEl.getAttribute('href') || '').endsWith('#play'),
		'SVG <use> blob href must preserve #play fragment',
	);

	const batch = [];
	for (let id = 100; id < 220; id++) {
		batch.push({ op: MUTATION_OP.CREATE_EL, nodeId: id, tagName: 'div' });
		batch.push({ op: MUTATION_OP.APPEND, parentId: 0, childId: id });
	}
	vp.enqueue(batch);
	vp.flush();
	for (const el of rootEl.children) {
		const orig = el.getBoundingClientRect;
		el.getBoundingClientRect = () => {
			rectCalls++;
			return orig.call(el);
		};
	}
	const caps = [];
	for (let i = 0; i < 120; i++) {
		caps.push({
			op: MUTATION_OP.SET_ATTR,
			nodeId: 100 + i,
			name: 'class',
			value: 'c' + i,
		});
	}
	rectCalls = 0;
	vp.enqueue(caps);
	vp.flush();
	assert.ok(
		rectCalls <= 66,
		`Expected non-SAB syncDirtyLayouts cap <= 66, got ${rectCalls}`,
	);
	vp.dispose();
});

test('Cookies enforces 180-per-domain cap and 32 KiB Cookie header cap', async () => {
	const store = new Map();
	const db = {
		async get(_store, key) {
			return store.get(key);
		},
		async put(_store, value) {
			store.set(value.id, value);
			return value.id;
		},
		async delete(_store, key) {
			store.delete(key);
		},
		async getAll() {
			return Array.from(store.values());
		},
		async getAllFromIndex(_store, index, query) {
			if (index === 'domain') {
				return Array.from(store.values()).filter((c) => c.domain === query);
			}
			return Array.from(store.values());
		},
		async clear() {
			store.clear();
		},
		transaction() {
			const txStore = {
				get: (k) => db.get('cookies', k),
				put: (v) => db.put('cookies', v),
				delete: (k) => db.delete('cookies', k),
				getAll: () => db.getAll(),
				index: (name) => ({
					getAll: (q) => db.getAllFromIndex('cookies', name, q),
				}),
			};
			return {
				store: txStore,
				objectStore: () => txStore,
				done: Promise.resolve(),
			};
		},
	};
	const jar = new Cookies(db, (host) => (host.endsWith('.com') ? 'com' : null));
	const url = 'https://www.youtube.com/';
	for (let i = 0; i < 240; i++) {
		await jar.set(
			`ST_TEST_${i}=${'x'.repeat(250)}; Path=/; Domain=.youtube.com; Secure`,
			url,
		);
	}
	const domainEntries = Array.from(store.values()).filter(
		(c) => c.domain === 'youtube.com',
	);
	assert.ok(
		domainEntries.length <= 180,
		`Expected <= 180 cookies per domain, got ${domainEntries.length}`,
	);
	const header = (await jar.get(url)).header();
	assert.ok(
		header.length <= 32 * 1024,
		`Expected Cookie header <= 32 KiB, got ${header.length}`,
	);
});

test('WorkerPool.evictDeadSlot notifies sibling tabs sharing the same worker slot', () => {
	const pool = new WorkerPool({
		createWorker: () => ({
			postMessage() {},
			terminate() {},
			addEventListener() {},
			removeEventListener() {},
		}),
	});
	const site = 'https://example.test';
	pool.acquire('tab-a', site);
	pool.acquire('tab-b', site);
	const notified = [];
	pool.addSlotDeathListener('tab-a', (err) =>
		notified.push(['tab-a', err.message]),
	);
	pool.addSlotDeathListener('tab-b', (err) =>
		notified.push(['tab-b', err.message]),
	);

	pool.evictDeadSlot('tab-a', new Error('oom'));
	assert.deepEqual(notified, [['tab-b', 'oom']]);
	pool.dispose();
});

test('ViewportHost.syncDirtyLayouts prioritizes up to 6 ancestors above <video> and observeLayout flushes with pending empty', () => {
	const env = makeMockHostEnv();
	const synced = [];
	const vp = new ViewportHost(env.hostEl, {
		instanceId: 'vp-wave3b-shorts',
		hostDocument: env.hostDoc,
		baseUrl: 'https://www.youtube.com/',
		onLayoutSync: (entries) => synced.push(...entries),
	});

	// Build chain: #shorts-player (2) -> .html5-video-container (3) -> <video> (4)
	vp.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'div' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'div' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 2, name: 'id', value: 'shorts-player' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'div' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 4, tagName: 'video' },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
		{ op: MUTATION_OP.APPEND, parentId: 2, childId: 3 },
		{ op: MUTATION_OP.APPEND, parentId: 3, childId: 4 },
	]);
	vp.flush();

	const containerEl = env.shadowRoot.children.find((el) => el.tagName === 'DIV');
	const rootEl = containerEl.children.find((el) => el.tagName === 'DIV');
	const wrapperEl = rootEl.children.find((el) => el.tagName === 'DIV');
	const shortsPlayerEl = wrapperEl.children[0];
	shortsPlayerEl.getBoundingClientRect = () => ({
		x: 457,
		y: 113,
		left: 457,
		top: 113,
		right: 798,
		bottom: 720,
		width: 341,
		height: 607,
	});
	const videoContainerEl = shortsPlayerEl.children[0];
	videoContainerEl.getBoundingClientRect = () => ({
		x: 457,
		y: 113,
		left: 457,
		top: 113,
		right: 798,
		bottom: 113,
		width: 341,
		height: 0,
	});

	synced.length = 0;
	// Mark video dirty and flush; grandparent #shorts-player (2) MUST be measured.
	vp.enqueue([
		{ op: MUTATION_OP.SET_ATTR, nodeId: 4, name: 'data-dirty', value: '1' },
	]);
	vp.flush();
	const shortsEntry = synced.find((e) => e.nodeId === 2);
	assert.ok(
		shortsEntry && shortsEntry.height === 607,
		`Expected grandparent #shorts-player height 607, got ${JSON.stringify(shortsEntry)}`,
	);

	// observeLayout with pending empty must still measure on flush().
	synced.length = 0;
	vp.enqueue([{ op: MUTATION_OP.CREATE_EL, nodeId: 50, tagName: 'img' }]);
	vp.enqueue([{ op: MUTATION_OP.APPEND, parentId: 0, childId: 50 }]);
	vp.flush();
	const imgEl = rootEl.children.find((el) => el.tagName === 'IMG');
	imgEl.getBoundingClientRect = () => ({
		x: 10,
		y: 20,
		left: 10,
		top: 20,
		right: 46,
		bottom: 56,
		width: 36,
		height: 36,
	});
	synced.length = 0;
	vp.observeLayout(50);
	vp.flush();
	const imgEntry = synced.find((e) => e.nodeId === 50);
	assert.ok(
		imgEntry && imgEntry.width === 36 && imgEntry.height === 36,
		`Expected observeLayout + flush() to measure 36x36 img, got ${JSON.stringify(imgEntry)}`,
	);
	vp.dispose();
});

test('BridgeIntersectionObserver re-fires when geometry arrives and BridgeHTMLImageElement width/height reads measured layout', async () => {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
				export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	const mod = await import(`data:text/javascript;base64,${b64}`);
	const doc = new mod.VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);

	const geomMap = new Map();
	doc._readGeometry = (id) => geomMap.get(id) ?? null;
	const target = {};
	const observed = [];
	const handle = mod.installWorkerDomGlobals(target, {
		doc,
		url: 'https://www.youtube.com/shorts',
		origin: 'https://www.youtube.com',
		onObserveLayout: (nodeId, obs) => observed.push([nodeId, obs]),
	});
	const img = doc.createElement('img');
	doc.body.appendChild(img);

	const calls = [];
	const io = new target.IntersectionObserver((entries) => {
		for (const e of entries) {
			calls.push({
				w: e.boundingClientRect.width,
				h: e.boundingClientRect.height,
				isIntersecting: e.isIntersecting,
			});
		}
	});
	io.observe(img);
	assert.equal(handle.isLayoutObserved(img.nodeId), true);
	await new Promise((r) => setTimeout(r, 15));
	// Before LAYOUT_SYNC arrives, ytCoreImageHost must NOT receive a premature 0x0 entry.
	assert.equal(calls.length, 0);

	geomMap.set(img.nodeId, {
		x: 16,
		y: 620,
		left: 16,
		top: 620,
		right: 52,
		bottom: 656,
		width: 36,
		height: 36,
	});
	handle.notifyLayoutChanged();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(calls.length, 1);
	assert.equal(calls[0].w, 36);
	assert.equal(calls[0].h, 36);
	assert.equal(calls[0].isIntersecting, true);
	assert.equal(img.width, 36);
	assert.equal(img.height, 36);
	io.disconnect();
	assert.equal(handle.isLayoutObserved(img.nodeId), false);
	handle.dispose();
});
