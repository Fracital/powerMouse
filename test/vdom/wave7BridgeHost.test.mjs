import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import {
	installWorkerDomGlobals,
	MUTATION_OP,
	ViewportHost,
	VirtualDocument,
} from '../../dist/vdom.mjs';

function makeMockHostDoc() {
	class MockEl {
		constructor(tag) {
			this.nodeType = 1;
			this.tagName = tag.toUpperCase();
			this.attrs = new Map();
			this.children = [];
			this.parentNode = null;
			this.style = {
				cssText: '',
				setProperty() {},
				removeProperty() {},
			};
			this.listeners = new Map();
			this.rect = { x: 0, y: 0, left: 0, top: 0, width: 320, height: 180 };
			this.scrollTop = 0;
			this.scrollLeft = 0;
			this.clientWidth = 320;
			this.clientHeight = 180;
			this._src = '';
			this.srcAssignCount = 0;
			this.paused = true;
			this.ended = false;
			this.playCount = 0;
			this.muted = false;
			this.volume = 1;
		}
		get src() {
			return this._src || this.attrs.get('src') || '';
		}
		set src(v) {
			this.srcAssignCount++;
			this._src = String(v);
			this.attrs.set('src', String(v));
		}
		play() {
			this.playCount++;
			return new Promise(() => {});
		}
		pause() {
			this.paused = true;
		}
		setAttribute(k, v) {
			this.attrs.set(k, String(v));
			if (k === 'src') this._src = String(v);
		}
		getAttribute(k) {
			return this.attrs.has(k) ? this.attrs.get(k) : null;
		}
		removeAttribute(k) {
			this.attrs.delete(k);
			if (k === 'src') this._src = '';
		}
		contains(other) {
			let cur = other;
			while (cur) {
				if (cur === this) return true;
				cur = cur.parentNode;
			}
			return false;
		}
		appendChild(child) {
			if (child.parentNode) {
				const idx = child.parentNode.children.indexOf(child);
				if (idx >= 0) child.parentNode.children.splice(idx, 1);
			}
			child.parentNode = this;
			this.children.push(child);
			return child;
		}
		removeChild(child) {
			const idx = this.children.indexOf(child);
			if (idx >= 0) this.children.splice(idx, 1);
			child.parentNode = null;
			return child;
		}
		addEventListener(type, fn) {
			let list = this.listeners.get(type);
			if (!list) {
				list = [];
				this.listeners.set(type, list);
			}
			list.push(fn);
		}
		removeEventListener(type, fn) {
			const list = this.listeners.get(type);
			if (!list) return;
			const idx = list.indexOf(fn);
			if (idx >= 0) list.splice(idx, 1);
		}
		getBoundingClientRect() {
			return {
				...this.rect,
				right: this.rect.left + this.rect.width,
				bottom: this.rect.top + this.rect.height,
			};
		}
		attachShadow() {
			const sr = new MockEl('#shadow-root');
			sr.nodeType = 11;
			sr.host = this;
			this.shadowRoot = sr;
			return sr;
		}
	}

	const hostDoc = {
		createElement: (tag) => new MockEl(tag),
		createElementNS: (_ns, tag) => new MockEl(tag),
		createTextNode: (text) => ({
			nodeType: 3,
			textContent: text,
			parentNode: null,
		}),
		createComment: (text) => ({
			nodeType: 8,
			textContent: text,
			parentNode: null,
		}),
		createDocumentFragment: () => new MockEl('#fragment'),
		addEventListener() {},
		removeEventListener() {},
		documentElement: new MockEl('html'),
		head: new MockEl('head'),
		body: new MockEl('body'),
		defaultView: {
			innerWidth: 1280,
			innerHeight: 720,
			devicePixelRatio: 1,
		},
	};
	return { hostDoc, container: new MockEl('div') };
}

function makeDoc() {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return doc;
}

describe('wave7 bridge/host fixes', () => {
	it('enhances elements inside DSD parsed via DOMParser.parseFromString', () => {
		const target = {};
		const doc = makeDoc();
		const bridge = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.reddit.com/',
			origin: 'https://www.reddit.com',
		});
		try {
			const parser = new target.DOMParser();
			const parsed = parser.parseFromString(
				'<div id="host"><template shadowrootmode="open"><span id="inner">ok</span></template></div>',
				'text/html',
			);
			const host = parsed.getElementById('host');
			assert.ok(host?.shadowRoot, 'expected declarative shadowRoot');
			const inner = host.shadowRoot.getElementById('inner');
			assert.ok(inner, 'expected element inside DSD');
			assert.equal(typeof inner.attachInternals, 'function');
			const internals = inner.attachInternals();
			assert.equal(internals.shadowRoot, null);
		} finally {
			bridge.dispose();
		}
	});

	it('throws NotSupportedError on duplicate attachInternals and reflects role/aria* properties', () => {
		const target = {};
		const doc = makeDoc();
		const bridge = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.reddit.com/',
			origin: 'https://www.reddit.com',
		});
		try {
			const el = doc.createElement('div');
			const internals = el.attachInternals();
			assert.throws(
				() => el.attachInternals(),
				(err) => err?.name === 'NotSupportedError',
			);
			assert.equal(internals.role, null);
			assert.equal(internals.ariaLabel, null);
			internals.role = 'button';
			internals.ariaLabel = 'Settings';
			internals.ariaExpanded = 'true';
			internals.ariaHidden = 'false';
			internals.ariaDisabled = 'false';
			internals.ariaChecked = 'mixed';
			internals.ariaSelected = 'true';
			internals.ariaPressed = 'true';
			internals.ariaCurrent = 'page';
			internals.ariaHasPopup = 'menu';
			internals.ariaControls = 'menu-1';
			internals.ariaDescribedBy = 'desc-1';
			internals.ariaLabelledBy = 'lbl-1';
			internals.ariaLive = 'polite';
			internals.ariaModal = 'true';
			internals.ariaOrientation = 'vertical';
			internals.ariaRoleDescription = 'menu trigger';
			assert.equal(internals.role, 'button');
			assert.equal(internals.ariaLabel, 'Settings');
			assert.equal(internals.ariaExpanded, 'true');
			assert.equal(internals.ariaHasPopup, 'menu');
			assert.equal(internals.ariaRoleDescription, 'menu trigger');
			internals.ariaLabel = null;
			assert.equal(internals.ariaLabel, null);
		} finally {
			bridge.dispose();
		}
	});

	it('defers _notifyCustomElementDefined until after construction and warns on upgrade failure', () => {
		const target = {};
		const doc = makeDoc();
		const bridge = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.reddit.com/',
			origin: 'https://www.reddit.com',
		});
		const origWarn = console.warn;
		const warnings = [];
		console.warn = (...args) => warnings.push(args);
		const definedOrder = [];
		const origNotify = doc._notifyCustomElementDefined.bind(doc);
		doc._notifyCustomElementDefined = (el) => {
			definedOrder.push(`defined:${el.localName}`);
			return origNotify(el);
		};
		try {
			const elOk = doc.createElement('x-good');
			doc.body.appendChild(elOk);
			target.customElements.define(
				'x-good',
				class extends target.HTMLElement {
					constructor() {
						super();
						definedOrder.push('ctor:x-good');
					}
				},
			);
			assert.deepEqual(definedOrder, ['ctor:x-good', 'defined:x-good']);

			definedOrder.length = 0;
			const elBad = doc.createElement('x-bad');
			doc.body.appendChild(elBad);
			target.customElements.define(
				'x-bad',
				class extends target.HTMLElement {
					constructor() {
						super();
						throw new Error('boom');
					}
				},
			);
			assert.deepEqual(definedOrder, []);
			assert.equal(warnings.length, 1);
			assert.match(String(warnings[0][0]), /<x-bad>/);
		} finally {
			console.warn = origWarn;
			bridge.dispose();
		}
	});

	it('walks composed ancestors in IntersectionObserver when root contains target across ShadowRoot', async () => {
		const target = {};
		const doc = makeDoc();
		const geomMap = new Map();
		doc._readGeometry = (id) => geomMap.get(id) ?? null;
		const bridge = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.reddit.com/',
			origin: 'https://www.reddit.com',
			getViewport: () => ({ width: 800, height: 600 }),
		});
		try {
			const rootEl = doc.createElement('div');
			doc.body.appendChild(rootEl);
			const hostEl = doc.createElement('div');
			rootEl.appendChild(hostEl);
			const sr = hostEl.attachShadow({ mode: 'open' });
			const sentinel = doc.createElement('div');
			sr.appendChild(sentinel);

			geomMap.set(rootEl.nodeId, {
				x: 0,
				y: 0,
				left: 0,
				top: 0,
				right: 400,
				bottom: 400,
				width: 400,
				height: 400,
			});

			const entries = await new Promise((resolve) => {
				const io = new target.IntersectionObserver(
					(list) => {
						io.disconnect();
						resolve(list);
					},
					{ root: rootEl },
				);
				io.observe(sentinel);
			});
			assert.equal(entries.length, 1);
			assert.equal(entries[0].isIntersecting, true);
		} finally {
			bridge.dispose();
		}
	});

	it('queues media_attach_ms before ms_create, skips duplicate src reassign, and resumes pending media_play retry on reparent', async () => {
		const origMediaSource = globalThis.MediaSource;
		const origCreateObjectURL = URL.createObjectURL;
		const origRevokeObjectURL = URL.revokeObjectURL;
		class MockMediaSource {
			constructor() {
				this.readyState = 'closed';
			}
			addEventListener() {}
			removeEventListener() {}
		}
		let urlCounter = 0;
		globalThis.MediaSource = MockMediaSource;
		URL.createObjectURL = () => `blob:mock-${++urlCounter}`;
		URL.revokeObjectURL = () => {};

		const { hostDoc, container } = makeMockHostDoc();
		const vp = new ViewportHost(container, {
			hostDocument: hostDoc,
			instanceId: 'wave7-media-test',
			baseUrl: 'https://www.youtube.com/shorts',
		});
		try {
			vp.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'div' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 11, tagName: 'div' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 12, tagName: 'video' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 10 },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 11 },
				{ op: MUTATION_OP.APPEND, parentId: 10, childId: 12 },
			]);
			vp.flush();

			const videoEl = vp.getNode(12);
			assert.ok(videoEl);

			// Attach before ms_create should queue and flush on ms_create.
			vp.handleMediaCommand({ type: 'media_attach_ms', nodeId: 12, msId: 7 });
			assert.equal(videoEl.srcAssignCount, 0);

			vp.handleMediaCommand({ type: 'ms_create', msId: 7 });
			assert.equal(videoEl.src, 'blob:mock-1');
			assert.equal(videoEl.srcAssignCount, 1);

			// Duplicate attach with same msId and blobUrl must not reset el.src.
			vp.handleMediaCommand({ type: 'media_attach_ms', nodeId: 12, msId: 7 });
			assert.equal(videoEl.srcAssignCount, 1);

			// media_play hitting NotAllowedError keeps play intent during muted retry across reparenting.
			videoEl.paused = true;
			let callIdx = 0;
			videoEl.play = () => {
				videoEl.playCount++;
				callIdx++;
				if (callIdx === 1) {
					const err = new Error('not allowed');
					err.name = 'NotAllowedError';
					return Promise.reject(err);
				}
				return new Promise(() => {});
			};
			vp.handleMediaCommand({ type: 'media_play', nodeId: 12 });
			await Promise.resolve();
			await Promise.resolve();
			assert.equal(videoEl.playCount, 2);
			assert.equal(videoEl.muted, true);

			vp.enqueue([{ op: MUTATION_OP.APPEND, parentId: 11, childId: 12 }]);
			vp.flush();
			assert.equal(videoEl.playCount, 3);
		} finally {
			vp.dispose();
			globalThis.MediaSource = origMediaSource;
			URL.createObjectURL = origCreateObjectURL;
			URL.revokeObjectURL = origRevokeObjectURL;
		}
	});

	it('forwards offsetX/offsetY in all 3 vdomWorker.ts event paths', () => {
		const src = fs.readFileSync(
			new URL('../../src/vdom/vdomWorker.ts', import.meta.url),
			'utf8',
		);
		assert.match(src, /const offsetX = typeof ev\.offsetX === 'number'/);
		assert.match(src, /const offsetY = typeof ev\.offsetY === 'number'/);
		assert.match(
			src,
			/offsetX:\s*typeof data\.offsetX === 'number' \? data\.offsetX : undefined/,
		);
		assert.match(src, /offsetX: \(msg as \{ offsetX\?: number \}\)\.offsetX,/);
		assert.match(src, /offsetY: \(msg as \{ offsetY\?: number \}\)\.offsetY,/);
	});
});
