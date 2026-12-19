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

	const rootEl = env.shadowRoot.children.find((el) => el.tagName === 'DIV');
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
