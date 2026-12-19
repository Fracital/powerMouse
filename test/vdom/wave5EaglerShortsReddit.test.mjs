import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const { ViewportHost } = await import('../../dist/vdom.mjs');

async function loadUnifiedBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
				export { VirtualWorker } from './src/realm/mdnIndexedDbAndWorkers.ts';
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
	return import(`data:text/javascript;base64,${b64}`);
}

test('Document.parseHTMLUnsafe allows direct insertion into live document with DSD', async () => {
	const mod = await loadUnifiedBundle();
	const doc = new mod.VirtualDocument({ url: 'https://www.reddit.com/' });
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	const target = {};
	const handle = mod.installWorkerDomGlobals(target, {
		doc,
		url: 'https://www.reddit.com/',
		origin: 'https://www.reddit.com',
	});

	const parsed = target.Document.parseHTMLUnsafe(
		'<!doctype html><html><body><div id="partial"><template shadowrootmode="open"><span>ok</span></template><p>post</p></div></body></html>',
	);
	const partial = parsed.getElementById('partial');
	assert.ok(partial);
	assert.ok(partial.shadowRoot);
	// Must NOT throw Cross-document node access denied.
	doc.body.appendChild(partial);
	assert.equal(doc.getElementById('partial'), partial);
	handle.dispose();
});

test('document.adoptNode keeps nested <template> contents inert without live-doc mutations', async () => {
	const mod = await loadUnifiedBundle();
	const doc = new mod.VirtualDocument({ url: 'https://www.reddit.com/' });
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	const mutations = [];
	doc.setMutationSink((ev) => mutations.push(ev));

	const container = doc.createElement('div');
	doc.body.appendChild(container);
	container.innerHTML =
		'<template id="outer"><article><span class="live">ok</span><template id="inner"><b class="inert">hidden</b></template></article></template>';
	const outer = container.querySelector('#outer');
	mutations.length = 0;

	const adopted = doc.adoptNode(outer.content);
	assert.ok(adopted.querySelector('.live'));
	const emittedInert = mutations.some(
		(m) =>
			m.kind === 'setAttribute' && m.name === 'class' && m.value === 'inert',
	);
	assert.equal(
		emittedInert,
		false,
		'nested <template> contents must not emit live-document mutations during adoptNode',
	);
});

test('ViewportHost.syncDirtyLayouts measures <video> and up to 8 ancestors when a grandparent container is dirty', () => {
	const mkStyle = () => {
		const map = new Map();
		return {
			setProperty(k, v) {
				map.set(k, String(v));
			},
			removeProperty(k) {
				map.delete(k);
			},
			getPropertyValue(k) {
				return map.get(k) ?? '';
			},
			get cssText() {
				return Array.from(map.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				map.clear();
				for (const part of String(val ?? '').split(';')) {
					const idx = part.indexOf(':');
					if (idx <= 0) continue;
					const k = part.slice(0, idx).trim();
					const v = part.slice(idx + 1).trim();
					if (k) map.set(k, v);
				}
			},
		};
	};
	const mkNode = (nodeType, tagName = '') => {
		const node = {
			nodeType,
			tagName,
			localName: tagName.toLowerCase(),
			children: [],
			childNodes: [],
			parentNode: null,
			ownerDocument: null,
			shadowRoot: null,
			style: mkStyle(),
			dataset: {},
			attrs: new Map(),
			isConnected: true,
			attachShadow() {
				const sr = mkNode(11, '#shadow-root');
				sr.host = this;
				sr.adoptedStyleSheets = [];
				this.shadowRoot = sr;
				return sr;
			},
			setAttribute(k, v) {
				this.attrs.set(k, String(v));
			},
			getAttribute(k) {
				return this.attrs.get(k) ?? null;
			},
			removeAttribute(k) {
				this.attrs.delete(k);
			},
			hasAttribute(k) {
				return this.attrs.has(k);
			},
			appendChild(c) {
				c.parentNode = this;
				this.children.push(c);
				this.childNodes.push(c);
				return c;
			},
			removeChild(c) {
				this.children = this.children.filter((x) => x !== c);
				this.childNodes = this.childNodes.filter((x) => x !== c);
				c.parentNode = null;
				return c;
			},
			insertBefore(c, ref) {
				if (!ref) return this.appendChild(c);
				const idx = this.childNodes.indexOf(ref);
				if (idx === -1) return this.appendChild(c);
				c.parentNode = this;
				this.childNodes.splice(idx, 0, c);
				this.children.splice(idx, 0, c);
				return c;
			},
			contains(n) {
				let cur = n;
				while (cur) {
					if (cur === this) return true;
					cur = cur.parentNode;
				}
				return false;
			},
			addEventListener() {},
			removeEventListener() {},
			getBoundingClientRect() {
				return {
					x: 0,
					y: 0,
					left: 0,
					top: 0,
					right: 341,
					bottom: 606,
					width: 341,
					height: 606,
				};
			},
			get firstChild() {
				return this.childNodes[0] ?? null;
			},
		};
		return node;
	};
	const rootEl = mkNode(1, 'DIV');
	const hostDoc = {
		createElement: (tag) => mkNode(1, tag.toUpperCase()),
		createTextNode: (t) => ({ nodeType: 3, textContent: t, parentNode: null }),
		createComment: (t) => ({ nodeType: 8, textContent: t, parentNode: null }),
		createDocumentFragment: () => mkNode(11),
		addEventListener() {},
		removeEventListener() {},
		getElementById: () => null,
		defaultView: {
			getComputedStyle: () => ({
				getPropertyValue: () => '',
				display: 'block',
				visibility: 'visible',
				opacity: '1',
			}),
		},
	};
	rootEl.ownerDocument = hostDoc;
	const measured = [];
	const host = new ViewportHost(rootEl, {
		instanceId: 'wave5-test',
		baseUrl: 'https://www.youtube.com/shorts/abc',
		hostDocument: hostDoc,
		onLayoutSync: (batch) => {
			for (const entry of batch) measured.push(entry.nodeId);
		},
	});
	// Build chain: renderer (10) -> shortContainer (11) -> playerContainer (12) ->
	// ytdPlayer (13) -> shortsPlayer (14) -> html5Container (15) -> video (16)
	const ids = [10, 11, 12, 13, 14, 15, 16];
	const nodes = ids.map((id) => {
		const n = mkNode(1, id === 16 ? 'VIDEO' : 'DIV');
		host.nodes.set(id, n);
		host.nodeIds.set(n, id);
		host.nodeTagNames.set(id, id === 16 ? 'video' : 'div');
		return n;
	});
	rootEl.appendChild(nodes[0]);
	for (let i = 0; i < nodes.length - 1; i++) {
		nodes[i].appendChild(nodes[i + 1]);
	}
	host.mediaNodeIds.add(16);
	// Only the great-great-grandparent (ytdPlayer, id 13) is marked dirty.
	host.dirtyLayoutNodeIds.add(13);
	host.syncDirtyLayouts();
	assert.ok(
		measured.includes(16),
		'expected <video> (16) to be measured when ancestor 13 is dirty',
	);
	assert.ok(
		measured.includes(14),
		'expected #shorts-player (14) to be measured when ancestor 13 is dirty',
	);
	host.dispose();
});

test('BridgeIntersectionObserver reports intersecting for visible unmeasured descendant with element root', async () => {
	const mod = await loadUnifiedBundle();
	const doc = new mod.VirtualDocument({
		url: 'https://www.youtube.com/shorts',
	});
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	doc._readGeometry = (id) =>
		id === root.nodeId
			? {
					x: 0,
					y: 0,
					left: 0,
					top: 0,
					right: 1280,
					bottom: 800,
					width: 1280,
					height: 800,
				}
			: null;
	const target = {};
	const handle = mod.installWorkerDomGlobals(target, {
		doc,
		url: 'https://www.youtube.com/shorts',
		origin: 'https://www.youtube.com',
	});
	const root = doc.createElement('div');
	const pfp = doc.createElement('img');
	root.appendChild(pfp);
	doc.body.appendChild(root);

	const results = [];
	const io = new target.IntersectionObserver(
		(entries) => {
			for (const e of entries) results.push(e.isIntersecting);
		},
		{ root },
	);
	io.observe(pfp);
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(results.length, 1);
	assert.equal(results[0], true);
	io.disconnect();
	handle.dispose();
});

test('VirtualWorker preserves WebAssembly.Module in postMessage instead of cloning to {}', async () => {
	const mod = await loadUnifiedBundle();
	// Minimal valid WASM module magic + version header.
	const wasmBytes = new Uint8Array([
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	]);
	const wasmModule = await WebAssembly.compile(wasmBytes);
	const received = [];
	const w = new mod.VirtualWorker('https://eaglercraft.com/worker.js', {
		origin: 'https://eaglercraft.com',
		executor: (ctx) => {
			ctx.onMessage((data) => {
				received.push(data);
			});
		},
	});
	w.postMessage({ mod: wasmModule });
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(received.length, 1);
	assert.equal(received[0].mod instanceof WebAssembly.Module, true);
	w.terminate();
});
