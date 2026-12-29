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
let viewportHostMod;
let virtualDomMod;
let bridgeMod;
let styleMod;
let ringMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w28-site-polish-'));
	const entries = [
		['ViewportHost.ts', 'ViewportHost.mjs'],
		['VirtualDOM.ts', 'VirtualDOM.mjs'],
		['WorkerDomBridge.ts', 'WorkerDomBridge.mjs'],
		['ScopedCSS.ts', 'ScopedCSS.mjs'],
		['MutationRing.ts', 'MutationRing.mjs'],
	];
	await Promise.all(
		entries.map(([src, out]) =>
			esbuild.build({
				entryPoints: [path.join(REPO_ROOT, 'src/vdom', src)],
				bundle: true,
				format: 'esm',
				platform: 'node',
				outfile: path.join(tmpDir, out),
				logLevel: 'silent',
			}),
		),
	);
	[viewportHostMod, virtualDomMod, bridgeMod, styleMod, ringMod] =
		await Promise.all(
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

function createFakeStyle(onChange) {
	const props = new Map();
	const style = {
		get cssText() {
			return Array.from(props.entries())
				.map(
					([k, v]) => `${k}: ${v.value}${v.priority ? ` !${v.priority}` : ''};`,
				)
				.join(' ');
		},
		set cssText(val) {
			props.clear();
			for (const decl of String(val ?? '').split(';')) {
				const idx = decl.indexOf(':');
				if (idx === -1) continue;
				const name = decl.slice(0, idx).trim().toLowerCase();
				let raw = decl.slice(idx + 1).trim();
				let priority = '';
				if (/!important\s*$/i.test(raw)) {
					priority = 'important';
					raw = raw.replace(/!important\s*$/i, '').trim();
				}
				if (name && raw) props.set(name, { value: raw, priority });
			}
			onChange?.();
		},
		setProperty(name, value, priority = '') {
			props.set(String(name).toLowerCase(), {
				value: String(value),
				priority: String(priority ?? ''),
			});
			onChange?.();
		},
		removeProperty(name) {
			props.delete(String(name).toLowerCase());
			onChange?.();
		},
		getPropertyValue(name) {
			return props.get(String(name).toLowerCase())?.value ?? '';
		},
	};
	return style;
}

function createMockHostDoc() {
	const makeEl = (tagName) => {
		const attrs = new Map();
		const listeners = new Map();
		const el = {
			nodeType: 1,
			tagName: tagName.toUpperCase(),
			localName: tagName.toLowerCase(),
			className: '',
			textContent: '',
			parentNode: null,
			children: [],
			isConnected: true,
			ownerDocument: null,
			style: null,
			setAttribute(name, value) {
				const k = String(name).toLowerCase();
				attrs.set(k, String(value));
				if (k === 'style') {
					el.style.cssText = String(value);
				} else if (k === 'class') {
					el.className = String(value);
				}
			},
			getAttribute(name) {
				const k = String(name).toLowerCase();
				if (k === 'style')
					return el.style.cssText || attrs.get('style') || null;
				return attrs.has(k) ? attrs.get(k) : null;
			},
			removeAttribute(name) {
				const k = String(name).toLowerCase();
				attrs.delete(k);
				if (k === 'style') el.style.cssText = '';
			},
			hasAttribute(name) {
				return attrs.has(String(name).toLowerCase());
			},
			appendChild(child) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = el;
				el.children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = el;
				const idx = ref ? el.children.indexOf(ref) : -1;
				if (idx === -1) el.children.push(child);
				else el.children.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = el.children.indexOf(child);
				if (idx !== -1) el.children.splice(idx, 1);
				child.parentNode = null;
				return child;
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
			dispatch(type) {
				for (const fn of Array.from(listeners.get(type) ?? [])) {
					fn({ type, target: el });
				}
			},
			attachShadow({ mode }) {
				const sr = {
					mode,
					adoptedStyleSheets: [],
					children: [],
					get firstChild() {
						return sr.children[0] ?? null;
					},
					appendChild(child) {
						child.parentNode = sr;
						sr.children.push(child);
						return child;
					},
					removeChild(child) {
						const idx = sr.children.indexOf(child);
						if (idx !== -1) sr.children.splice(idx, 1);
						child.parentNode = null;
						return child;
					},
					addEventListener() {},
					removeEventListener() {},
				};
				el._shadowRoot = sr;
				return sr;
			},
		};
		el.style = createFakeStyle(() => {
			attrs.set('style', el.style.cssText);
		});
		return el;
	};

	const hostDoc = {
		head: makeEl('head'),
		createElement(tag) {
			const el = makeEl(tag);
			el.ownerDocument = hostDoc;
			return el;
		},
		createTextNode(data) {
			return {
				nodeType: 3,
				textContent: String(data),
				parentNode: null,
				appendChild() {
					return this;
				},
				insertBefore() {
					return this;
				},
				removeChild() {
					return this;
				},
			};
		},
		addEventListener() {},
		removeEventListener() {},
	};
	return hostDoc;
}

describe('Wave 28 site polish: BBC Piano sticky iframe & YT Shorts media_play retry', () => {
	test('ViewportHost renders unmounted <iframe> as <div> and syncs width/height presentation attrs across style writes', () => {
		const { ViewportHost } = viewportHostMod;
		const { MUTATION_OP } = ringMod;
		const hostDoc = createMockHostDoc();
		const hostEl = hostDoc.createElement('div');

		const vp = new ViewportHost(hostEl, {
			instanceId: 'w28-iframe-test',
			hostDocument: hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});

		// Mirror Piano containerService.initResizeHandler:
		//   t = createElement('iframe'); t.width = '100%'; t.height = '100%';
		//   t.setAttribute('style', 'position: absolute !important; z-index: -1 !important;');
		//   container.prepend(t);
		vp.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'div' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 10 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 11, tagName: 'iframe' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 11, name: 'width', value: '100%' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 11, name: 'height', value: '100%' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 11,
				name: 'style',
				value: 'position: absolute !important; z-index: -1 !important;',
			},
			{ op: MUTATION_OP.APPEND, parentId: 10, childId: 11 },
		]);
		vp.flush();

		const outerEl = hostEl._shadowRoot.children.find(
			(c) => c.localName === 'div',
		);
		const rootEl = outerEl.children[0];
		const containerEl = rootEl.children[0];
		const iframePlaceholder = containerEl.children[0];
		assert.ok(iframePlaceholder, 'iframe placeholder node must exist');
		assert.equal(
			iframePlaceholder.localName,
			'div',
			'unmounted <iframe> must render as <div> (not UA display:none <template>)',
		);
		assert.equal(iframePlaceholder.style.getPropertyValue('width'), '100%');
		assert.equal(iframePlaceholder.style.getPropertyValue('height'), '100%');
		assert.equal(
			iframePlaceholder.style.getPropertyValue('position'),
			'absolute',
		);
		assert.equal(iframePlaceholder.style.getPropertyValue('z-index'), '-1');

		// Removing style re-applies width/height presentation attrs
		vp.enqueue([{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 11, name: 'style' }]);
		vp.flush();
		assert.equal(iframePlaceholder.style.getPropertyValue('width'), '100%');
		assert.equal(iframePlaceholder.style.getPropertyValue('height'), '100%');

		// mountChildViewport must still replace the inert placeholder cleanly
		const childVp = vp.mountChildViewport(11, { instanceId: 'w28-child-11' });
		assert.ok(
			childVp,
			'mountChildViewport must succeed on <div> iframe placeholder',
		);
		const replaced = containerEl.children[0];
		assert.notEqual(replaced, iframePlaceholder);
		assert.equal(
			replaced.getAttribute('data-stomp-child-viewport'),
			'w28-child-11',
		);
		assert.equal(replaced.style.getPropertyValue('width'), '100%');
		assert.equal(replaced.style.getPropertyValue('height'), '100%');

		vp.dispose();
	});

	test('VirtualDOM resolves in-worker about:blank iframe contentDocument viewport from frameElement geometry (not 1280x720)', () => {
		const { VirtualDocument } = virtualDomMod;
		const { installWorkerDomGlobals } = bridgeMod;
		const { ScopedStyleEngine } = styleMod;
		const { LayoutGeometryCache } = ringMod;

		const parentDoc = new VirtualDocument({
			url: 'https://buy-eu.piano.io/checkout/offer/show',
		});
		const geomCache = new LayoutGeometryCache();
		parentDoc.setGeometryReader((nodeId) => geomCache.readGeometry(nodeId));
		parentDoc.parseHTML(
			'<!doctype html><html><head></head><body><div id="checkout-container"></div></body></html>',
		);

		const target = {};
		const handle = installWorkerDomGlobals(target, {
			doc: parentDoc,
			styleEngine: new ScopedStyleEngine('w28-piano'),
			url: 'https://buy-eu.piano.io/checkout/offer/show',
			origin: 'https://buy-eu.piano.io',
			viewportWidth: 1265,
			viewportHeight: 720,
		});

		try {
			const container = parentDoc.getElementById('checkout-container');
			const sensor = parentDoc.createElement('iframe');
			sensor.setAttribute('width', '100%');
			sensor.setAttribute('height', '100%');
			sensor.setAttribute(
				'style',
				'position: absolute !important; z-index: -1 !important;',
			);
			container.appendChild(sensor);

			const p = sensor.contentWindow;
			const m = sensor.contentDocument;
			assert.ok(
				p && m,
				'about:blank sensor iframe must expose contentWindow/contentDocument',
			);

			// Piano containerService.h(p, m):
			const measurePianoHeight = () => {
				const n = p.document ? p.document.body : p.body;
				const r = m.documentElement || {};
				return Math.max(
					n.scrollHeight,
					r.scrollHeight,
					n.offsetHeight,
					r.offsetHeight,
					n.clientHeight,
					r.clientHeight,
				);
			};

			// Before LAYOUT_SYNC measures the sensor iframe, it must report 0 (NOT fallback 720!).
			assert.equal(m.documentElement.clientHeight, 0);
			assert.equal(m.documentElement.scrollHeight, 0);
			assert.equal(measurePianoHeight(), 0);

			// Host LAYOUT_SYNC reports the sensor iframe's real box (1265 x 76).
			geomCache.writeGeometry(sensor.nodeId, {
				x: 0,
				y: 0,
				width: 1265,
				height: 76,
				clientWidth: 1265,
				clientHeight: 76,
			});
			assert.equal(m.documentElement.clientWidth, 1265);
			assert.equal(m.documentElement.clientHeight, 76);
			assert.equal(m.documentElement.scrollWidth, 1265);
			assert.equal(m.documentElement.scrollHeight, 76);
			assert.equal(measurePianoHeight(), 76);

			// Subsequent container resize (e.g. 1265 x 120) propagates immediately.
			geomCache.writeGeometry(sensor.nodeId, {
				x: 0,
				y: 0,
				width: 1265,
				height: 120,
				clientWidth: 1265,
				clientHeight: 120,
			});
			assert.equal(measurePianoHeight(), 120);

			// Top-level document without frameElement still falls back to default window innerWidth/innerHeight (1280x720) when unmeasured.
			assert.equal(parentDoc.documentElement.clientHeight, 720);
			assert.equal(parentDoc.documentElement.clientWidth, 1280);
		} finally {
			handle.dispose();
		}
	});

	test('ViewportHost retries pending media_play on canplay after AbortError, and respects media_pause', async () => {
		const { ViewportHost } = viewportHostMod;
		const { MUTATION_OP } = ringMod;
		const hostDoc = createMockHostDoc();
		const hostEl = hostDoc.createElement('div');

		const vp = new ViewportHost(hostEl, {
			instanceId: 'w28-media-test',
			hostDocument: hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});

		vp.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 20, tagName: 'video' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 20 },
		]);
		vp.flush();

		const outerEl = hostEl._shadowRoot.children.find(
			(c) => c.localName === 'div',
		);
		const rootEl = outerEl.children[0];
		const videoEl = rootEl.children[0];
		let playCalls = 0;
		videoEl.paused = true;
		videoEl.muted = false;
		videoEl.volume = 1;
		videoEl.readyState = 0;
		videoEl.networkState = 2;
		videoEl.currentTime = 0;
		videoEl.duration = 15;
		videoEl.pause = () => {
			videoEl.paused = true;
		};
		videoEl.play = () => {
			playCalls += 1;
			if (playCalls === 1) {
				const err = new Error('interrupted by new load');
				err.name = 'AbortError';
				return Promise.reject(err);
			}
			videoEl.paused = false;
			return Promise.resolve();
		};

		// First media_play rejects with AbortError (MSE not ready yet).
		vp.handleMediaCommand({ type: 'media_play', nodeId: 20 });
		await new Promise((r) => setTimeout(r, 0));
		assert.equal(playCalls, 1);
		assert.equal(videoEl.paused, true);

		// When canplay fires, ViewportHost retries play() automatically.
		videoEl.readyState = 3;
		videoEl.dispatch('canplay');
		await new Promise((r) => setTimeout(r, 0));
		assert.equal(playCalls, 2);
		assert.equal(videoEl.paused, false);

		// If media_pause is called after an AbortError, canplay must NOT resume.
		playCalls = 0;
		videoEl.paused = true;
		vp.handleMediaCommand({ type: 'media_play', nodeId: 20 });
		await new Promise((r) => setTimeout(r, 0));
		assert.equal(playCalls, 1);
		vp.handleMediaCommand({ type: 'media_pause', nodeId: 20 });
		videoEl.dispatch('canplay');
		await new Promise((r) => setTimeout(r, 0));
		assert.equal(playCalls, 1);
		assert.equal(videoEl.paused, true);

		vp.dispose();
	});
});
