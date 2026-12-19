import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let vdomMod;
let realmMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w30-yt-searchbox-icons-'));
	const entries = [
		['src/vdom/index.ts', 'vdomIndex.mjs'],
		['src/realm/StompRealm.ts', 'StompRealm.mjs'],
	];
	await Promise.all(
		entries.map(([src, out]) =>
			esbuild.build({
				entryPoints: [path.join(REPO_ROOT, src)],
				bundle: true,
				format: 'esm',
				platform: 'node',
				outfile: path.join(tmpDir, out),
				logLevel: 'silent',
			}),
		),
	);
	[vdomMod, realmMod] = await Promise.all(
		entries.map(
			([, out]) => import(pathToFileURL(path.join(tmpDir, out)).href),
		),
	);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

/**
 * Minimal host-side DOM mirror that applies VirtualDocument mutation events
 * with the same pendingRemovedNodes semantics as ViewportHost (removed nodes
 * stay alive in the host node map during the batch and are only destroyed at
 * end-of-flush).
 */
function createHostMirror(doc) {
	const nodes = new Map();
	const makeHostNode = (id, tag) => ({
		id,
		tag,
		parent: null,
		children: [],
		attrs: new Map(),
	});

	// Seed existing document tree
	const seedTree = (vnode) => {
		const hn = makeHostNode(
			vnode.nodeId,
			vnode.localName || vnode.nodeName || '#node',
		);
		nodes.set(vnode.nodeId, hn);
		for (const c of vnode.childNodes) {
			const hc = seedTree(c);
			hc.parent = hn;
			hn.children.push(hc);
		}
		return hn;
	};
	seedTree(doc);

	const mutations = [];
	doc.setMutationSink((ev) => {
		mutations.push(ev);
		switch (ev.kind) {
			case 'createElement':
				nodes.set(ev.nodeId, makeHostNode(ev.nodeId, ev.tagName));
				break;
			case 'createText':
				nodes.set(ev.nodeId, makeHostNode(ev.nodeId, '#text'));
				break;
			case 'append': {
				const p = nodes.get(ev.parentId);
				const c = nodes.get(ev.childId);
				if (p && c) {
					if (c.parent) {
						const idx = c.parent.children.indexOf(c);
						if (idx !== -1) c.parent.children.splice(idx, 1);
					}
					c.parent = p;
					p.children.push(c);
				}
				break;
			}
			case 'insertBefore': {
				const p = nodes.get(ev.parentId);
				const c = nodes.get(ev.childId);
				const ref = nodes.get(ev.refId);
				if (p && c) {
					if (c.parent) {
						const idx = c.parent.children.indexOf(c);
						if (idx !== -1) c.parent.children.splice(idx, 1);
					}
					c.parent = p;
					const rIdx = ref ? p.children.indexOf(ref) : -1;
					if (rIdx >= 0) p.children.splice(rIdx, 0, c);
					else p.children.push(c);
				}
				break;
			}
			case 'remove': {
				const p = nodes.get(ev.parentId);
				const c = nodes.get(ev.childId);
				if (p && c && c.parent === p) {
					const idx = p.children.indexOf(c);
					if (idx !== -1) p.children.splice(idx, 1);
					c.parent = null;
				}
				break;
			}
			case 'setAttribute': {
				const n = nodes.get(ev.nodeId);
				if (n) n.attrs.set(ev.name, ev.value);
				break;
			}
			case 'removeAttribute': {
				const n = nodes.get(ev.nodeId);
				if (n) n.attrs.delete(ev.name);
				break;
			}
		}
	});

	return { nodes, mutations };
}

describe('Wave 30: YouTube double <yt-searchbox> host-mirror child removal on reparent', () => {
	test('custom element that clears children in disconnectedCallback during same-batch reparent leaves only 1 <form> on host', () => {
		const { VirtualDocument, installWorkerDomGlobals, ScopedStyleEngine } =
			vdomMod;

		const doc = new VirtualDocument({
			url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		});
		doc.parseHTML(
			'<!doctype html><html><body><div id="slot-a"></div><div id="slot-b"></div></body></html>',
		);

		const mirror = createHostMirror(doc);
		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine: new ScopedStyleEngine('yt-sb'),
			url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
			origin: 'https://www.youtube.com',
		});

		try {
			let renderSeq = 0;
			class YtSearchbox extends target.HTMLElement {
				connectedCallback() {
					const seq = renderSeq++;
					const hiddenInput = target.document.createElement('input');
					hiddenInput.className = 'ytSearchboxComponentHiddenFileInput';
					const wrapper = target.document.createElement('div');
					wrapper.className = 'ytSearchboxComponentInputWrapper';
					const form = target.document.createElement('form');
					form.className = 'ytSearchboxComponentSearchForm';
					wrapper.appendChild(form);
					const suggestions = target.document.createElement('div');
					suggestions.id = `i${seq}`;
					this.appendChild(hiddenInput);
					this.appendChild(wrapper);
					this.appendChild(suggestions);
				}
				disconnectedCallback() {
					// Unmount previous render while detached (exact yt-searchbox pattern)
					while (this.firstChild) {
						this.removeChild(this.firstChild);
					}
				}
			}
			target.customElements.define('yt-searchbox', YtSearchbox);

			const slotA = doc.querySelector('#slot-a');
			const slotB = doc.querySelector('#slot-b');
			const sb = target.document.createElement('yt-searchbox');
			slotA.appendChild(sb);

			// First render produced #i0
			assert.equal(sb.querySelectorAll('form').length, 1);
			assert.equal(mirror.nodes.get(sb.nodeId).children.length, 3);
			assert.equal(
				mirror.nodes.get(sb.nodeId).children[2].attrs.get('id'),
				'i0',
			);

			// Reparent in the same mutation batch (before _markPendingRemovedDestroyedOnHost)
			slotB.appendChild(sb);

			// VDOM has 3 children (#i1) and 1 <form>
			assert.equal(sb.children.length, 3);
			assert.equal(sb.querySelectorAll('form').length, 1);
			assert.equal(sb.children[2].id, 'i1');

			// Host mirror MUST also have only 3 children (#i1) and 1 <form>, NOT 6 (#i0 + #i1)!
			const hostSb = mirror.nodes.get(sb.nodeId);
			assert.equal(
				hostSb.children.length,
				3,
				`Expected 3 host children on <yt-searchbox>, got ${hostSb.children.length}`,
			);
			assert.equal(hostSb.children[2].attrs.get('id'), 'i1');
		} finally {
			handle.dispose();
		}
	});

	test('clearing children via textContent = "" while detached in pendingRemovedFromHost emits remove mutations', () => {
		const { VirtualDocument } = vdomMod;

		const doc = new VirtualDocument({
			url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		});
		doc.parseHTML(
			'<!doctype html><html><body><div id="a"></div><div id="b"></div></body></html>',
		);

		const mirror = createHostMirror(doc);
		const a = doc.querySelector('#a');
		const b = doc.querySelector('#b');
		const box = doc.createElement('div');
		const oldChild = doc.createElement('span');
		oldChild.id = 'old';
		box.appendChild(oldChild);
		a.appendChild(box);
		assert.equal(mirror.nodes.get(box.nodeId).children.length, 1);

		// Detach box, clear via textContent = '', then re-attach in same batch
		a.removeChild(box);
		box.textContent = '';
		const newChild = doc.createElement('span');
		newChild.id = 'new';
		box.appendChild(newChild);
		b.appendChild(box);

		const hostBox = mirror.nodes.get(box.nodeId);
		assert.equal(hostBox.children.length, 1);
		assert.equal(hostBox.children[0].attrs.get('id'), 'new');
	});
});

describe('Wave 30: NPR document.createAttribute / setAttributeNode stack overflow fix', () => {
	test('document.createAttribute and Document.prototype.createAttribute do not infinitely recurse with parity APIs installed', () => {
		const { VirtualDocument, bindWorkerDomToRealm, ScopedStyleEngine } =
			vdomMod;
		const { StompRealm } = realmMod;

		const doc = new VirtualDocument({ url: 'https://www.npr.org/' });
		doc.parseHTML(
			'<!doctype html><html><head><script></script></head><body></body></html>',
		);
		const realm = new StompRealm({
			id: 'w30-npr-attr',
			origin: 'https://www.npr.org',
			isolationMode: 'compartment',
		});
		const bridge = bindWorkerDomToRealm(realm, {
			doc,
			styleEngine: new ScopedStyleEngine('npr-w30'),
			url: 'https://www.npr.org/',
			origin: 'https://www.npr.org',
		});

		try {
			// Exact NPR GTM inline script pattern that caused RangeError: Maximum call stack size exceeded
			const result = realm.evaluate(`
				(() => {
					const s = document.createElement('script');
					const attr = document.createAttribute('data-ot-ignore');
					s.setAttributeNode(attr);

					const protoAttr = Document.prototype.createAttribute.call(document, 'data-proto');
					protoAttr.value = 'ok';
					s.setAttributeNode(protoAttr);

					const nsAttr = document.createAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href');
					nsAttr.value = '#icon';
					const pi = document.createProcessingInstruction('xml-stylesheet', 'href="a.css"');
					const resolver = document.createNSResolver(document.documentElement);

					return JSON.stringify({
						hasOtIgnore: s.hasAttribute('data-ot-ignore'),
						otIgnoreVal: s.getAttribute('data-ot-ignore'),
						protoVal: s.getAttribute('data-proto'),
						nsAttrName: nsAttr.name,
						nsAttrVal: nsAttr.value,
						piTarget: pi.target,
						piData: pi.data,
						hasResolver: resolver === document.documentElement,
					});
				})()
			`);
			const parsed = JSON.parse(result);
			assert.equal(parsed.hasOtIgnore, true);
			assert.equal(parsed.otIgnoreVal, '');
			assert.equal(parsed.protoVal, 'ok');
			assert.equal(parsed.nsAttrName, 'xlink:href');
			assert.equal(parsed.nsAttrVal, '#icon');
			assert.equal(parsed.piTarget, 'xml-stylesheet');
			assert.equal(parsed.piData, 'href="a.css"');
			assert.equal(parsed.hasResolver, true);
		} finally {
			bridge.dispose();
			realm.dispose();
		}
	});
});

describe('Wave 30: YouTube /watch #related thumbnails IntersectionObserver unmeasured fallback', () => {
	test('500ms fallback does NOT emit premature isIntersecting: true for unmeasured 0x0 targets when onObserveLayout is wired', async () => {
		const {
			VirtualDocument,
			installWorkerDomGlobals,
			ScopedStyleEngine,
			LayoutGeometryCache,
		} = vdomMod;

		const doc = new VirtualDocument({
			url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		});
		doc.parseHTML(
			'<!doctype html><html><body><div id="related"></div></body></html>',
		);

		const geometryCache = new LayoutGeometryCache({
			useSharedArrayBuffer: false,
		});
		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc,
			styleEngine: new ScopedStyleEngine('yt-rel-w30'),
			geometryCache,
			url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
			origin: 'https://www.youtube.com',
			innerWidth: 1280,
			innerHeight: 703,
			onObserveLayout: () => {},
		});

		try {
			const rel = doc.querySelector('#related');
			const img = doc.createElement('img');
			img.className = 'ytCoreImageHost';
			rel.appendChild(img);

			const entriesSeen = [];
			const io = new target.IntersectionObserver(
				(entries, obs) => {
					for (const e of entries) {
						entriesSeen.push({
							isIntersecting: e.isIntersecting,
							w: e.boundingClientRect.width,
							h: e.boundingClientRect.height,
						});
						// Mimic lazy-image loader that unobserves on isIntersecting: true
						// and only sets src when boundingClientRect.width > 0.
						if (e.isIntersecting) {
							obs.unobserve(e.target);
							if (e.boundingClientRect.width > 0) {
								e.target.setAttribute(
									'src',
									'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
								);
							}
						}
					}
				},
				{ rootMargin: '10%', threshold: 0.01 },
			);
			io.observe(img);

			// Wait past the 500ms unmeasured fallback timer before LAYOUT_SYNC arrives.
			await new Promise((r) => setTimeout(r, 560));

			// If fallback fired, it MUST have reported isIntersecting: false (NOT true with 0x0!)
			// so the lazy-image loader did NOT prematurely unobserve the thumbnail.
			for (const e of entriesSeen) {
				assert.equal(
					e.isIntersecting,
					false,
					`Expected unmeasured fallback to report isIntersecting: false, got ${JSON.stringify(e)}`,
				);
			}
			assert.equal(img.getAttribute('src'), null);

			// Now host LAYOUT_SYNC publishes the real 217x122 thumbnail geometry.
			geometryCache.writeGeometry(img.nodeId, {
				x: 901,
				y: 68,
				width: 217,
				height: 122,
				scrollTop: 0,
				scrollLeft: 0,
			});
			doc._onHostLayoutSync(img.nodeId, true);
			handle.notifyLayoutChanged();
			await new Promise((r) => setTimeout(r, 30));

			assert.equal(
				img.getAttribute('src'),
				'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
			);
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});
});
