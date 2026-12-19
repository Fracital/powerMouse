import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}w19-render-pipeline-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: [
			`export { ViewportHost } from './src/vdom/ViewportHost.ts';`,
			`export { computePreloadConcurrency, VdomWorkerRuntime } from './src/vdom/vdomWorker.ts';`,
			`export { MUTATION_OP, decodeMutationBatch } from './src/vdom/MutationRing.ts';`,
		].join('\n'),
		resolveDir: root,
		sourcefile: 'w19-render-pipeline-entry.ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	ViewportHost,
	computePreloadConcurrency,
	VdomWorkerRuntime,
	MUTATION_OP,
	decodeMutationBatch,
} = await import(pathToFileURL(bundlePath).href);

function createMockHostEnvironment() {
	const opLog = [];
	const scheduledFrames = new Map();
	let nextFrameId = 1;

	class MockStyle {
		constructor() {
			this.map = new Map();
		}
		setProperty(k, v) {
			this.map.set(k.toLowerCase(), String(v));
		}
		getPropertyValue(k) {
			return this.map.get(k.toLowerCase()) ?? '';
		}
		removeProperty(k) {
			this.map.delete(k.toLowerCase());
		}
		get cssText() {
			return Array.from(this.map.entries())
				.map(([k, v]) => `${k}: ${v}`)
				.join('; ');
		}
	}

	class MockNode {
		constructor(nodeType, tagName = '') {
			this.nodeType = nodeType;
			this.tagName = tagName ? tagName.toUpperCase() : '';
			this.localName = tagName ? tagName.toLowerCase() : '';
			this.parentNode = null;
			this.childNodes = [];
			this.attrs = new Map();
			this.style = new MockStyle();
			this.textContent = '';
			this.ownerDocument = null;
		}
		get firstChild() {
			return this.childNodes[0] ?? null;
		}
		get className() {
			return this.attrs.get('class') ?? '';
		}
		set className(v) {
			this.attrs.set('class', String(v));
		}
		setAttribute(k, v) {
			this.attrs.set(k, String(v));
		}
		getAttribute(k) {
			return this.attrs.get(k) ?? null;
		}
		hasAttribute(k) {
			return this.attrs.has(k);
		}
		removeAttribute(k) {
			this.attrs.delete(k);
		}
		contains(node) {
			let cur = node;
			while (cur) {
				if (cur === this) return true;
				cur = cur.parentNode;
			}
			return false;
		}
		appendChild(child) {
			if (child.nodeType === 11) {
				const moved = [...child.childNodes];
				child.childNodes.length = 0;
				opLog.push({
					op: 'appendFragment',
					parent: this.localName || '#root',
					count: moved.length,
					tags: moved.map((n) => n.localName || '#text'),
				});
				for (const m of moved) {
					m.parentNode = this;
					this.childNodes.push(m);
				}
				return child;
			}
			if (child.parentNode) {
				const idx = child.parentNode.childNodes.indexOf(child);
				if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
			}
			child.parentNode = this;
			this.childNodes.push(child);
			opLog.push({
				op: 'appendChild',
				parent: this.localName || '#root',
				child: child.localName || '#text',
			});
			return child;
		}
		insertBefore(child, ref) {
			if (!ref) return this.appendChild(child);
			const idx = this.childNodes.indexOf(ref);
			if (idx < 0) return this.appendChild(child);
			child.parentNode = this;
			this.childNodes.splice(idx, 0, child);
			opLog.push({
				op: 'insertBefore',
				parent: this.localName || '#root',
				child: child.localName || '#text',
			});
			return child;
		}
		removeChild(child) {
			const idx = this.childNodes.indexOf(child);
			if (idx >= 0) {
				this.childNodes.splice(idx, 1);
				child.parentNode = null;
			}
			return child;
		}
		addEventListener() {}
		removeEventListener() {}
	}

	class MockShadowRoot extends MockNode {
		constructor() {
			super(11, '');
			this.mode = 'closed';
			this.adoptedStyleSheets = [];
		}
	}

	const hostDoc = {
		head: null,
		createElement(tag) {
			const el = new MockNode(1, tag);
			el.ownerDocument = hostDoc;
			return el;
		},
		createTextNode(text) {
			const tn = new MockNode(3, '');
			tn.textContent = text;
			tn.ownerDocument = hostDoc;
			return tn;
		},
		createDocumentFragment() {
			const frag = new MockNode(11, '');
			frag.ownerDocument = hostDoc;
			return frag;
		},
		addEventListener() {},
		removeEventListener() {},
	};

	const hostEl = {
		ownerDocument: hostDoc,
		attachShadow() {
			return new MockShadowRoot();
		},
	};

	const scheduleFrame = (cb) => {
		const id = nextFrameId++;
		scheduledFrames.set(id, cb);
		return id;
	};
	const cancelFrame = (id) => {
		scheduledFrames.delete(id);
	};

	return {
		hostEl,
		hostDoc,
		opLog,
		scheduledFrames,
		scheduleFrame,
		cancelFrame,
	};
}

describe('w19 render pipeline & FCP hot paths', () => {
	test('ViewportHost batches consecutive APPEND ops into a DocumentFragment and bypasses special tags', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'w19-frag',
			hostDocument: env.hostDoc,
			scheduleFrame: env.scheduleFrame,
			cancelFrame: env.cancelFrame,
		});
		env.opLog.length = 0;

		host.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'div' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 10 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 11, tagName: 'span' },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 12, tagName: 'p' },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 13, tagName: 'a' },
			{ op: MUTATION_OP.APPEND, parentId: 10, childId: 11 },
			{ op: MUTATION_OP.APPEND, parentId: 10, childId: 12 },
			{ op: MUTATION_OP.APPEND, parentId: 10, childId: 13 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 20, tagName: 'select' },
			{ op: MUTATION_OP.APPEND, parentId: 10, childId: 20 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 21, tagName: 'svg' },
			{ op: MUTATION_OP.APPEND, parentId: 10, childId: 21 },
		]);

		host.flush();

		const fragOps = env.opLog.filter((e) => e.op === 'appendFragment');
		assert.equal(fragOps.length, 1);
		assert.deepEqual(fragOps[0].tags, ['span', 'p', 'a']);

		const directSpecialOps = env.opLog.filter(
			(e) =>
				e.op === 'appendChild' && (e.child === 'select' || e.child === 'svg'),
		);
		assert.equal(directSpecialOps.length, 2);
		host.dispose();
	});

	test('ViewportHost setRenderBlocked(false) flushes queued mutations synchronously', () => {
		const env = createMockHostEnvironment();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'w19-gate',
			hostDocument: env.hostDoc,
			scheduleFrame: env.scheduleFrame,
			cancelFrame: env.cancelFrame,
		});
		host.setRenderBlocked(true, 5000);
		env.opLog.length = 0;

		host.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 30, tagName: 'div' },
			{ op: MUTATION_OP.CREATE_TEXT, nodeId: 31, text: 'hello' },
			{ op: MUTATION_OP.APPEND, parentId: 30, childId: 31 },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 30 },
		]);

		// Not yet flushed before gate release.
		assert.equal(env.scheduledFrames.size, 1);
		assert.equal(env.opLog.length, 0);

		host.setRenderBlocked(false);

		// Immediately flushed and scheduled rAF cancelled.
		assert.equal(env.scheduledFrames.size, 0);
		assert.ok(env.opLog.length > 0);
		assert.equal(host.isRenderBlocked, false);
		host.dispose();
	});

	test('computePreloadConcurrency scales cleanly within [16, 48]', () => {
		assert.equal(computePreloadConcurrency(1), 16);
		assert.equal(computePreloadConcurrency(4), 16);
		assert.equal(computePreloadConcurrency(8), 24);
		assert.equal(computePreloadConcurrency(12), 36);
		assert.equal(computePreloadConcurrency(16), 48);
		assert.equal(computePreloadConcurrency(64), 48);
	});

	test('VdomWorkerRuntime coalesces consecutive redundant SET_TEXT and SET_ATTR mutations', () => {
		const frames = [];
		const runtime = new VdomWorkerRuntime(
			(msg) => {
				if (msg && msg.type === 'STOMP_MUTATIONS') {
					frames.push(msg.buffer);
				} else if (msg instanceof Uint8Array || ArrayBuffer.isView(msg)) {
					frames.push(msg);
				}
			},
			{ useWireProtocol: false },
		);

		runtime.handleMessage({
			type: 'INIT',
			tabId: 'w19-coalesce',
			url: 'https://example.com/',
			hardwareConcurrency: 8,
			html: '<div id="box">init</div>',
		});

		frames.length = 0;
		runtime.handleMessage({
			type: 'EVAL',
			requestId: '1',
			code: `
				const box = document.getElementById('box');
				box.setAttribute('data-k', '1');
				box.setAttribute('data-k', '2');
				box.setAttribute('data-k', '3');
				const t = box.firstChild;
				t.nodeValue = 'a';
				t.nodeValue = 'b';
				t.nodeValue = 'c';
			`,
		});

		runtime.flushMutations();
		const decoded = frames.flatMap((buf) =>
			buf instanceof ArrayBuffer ? decodeMutationBatch(buf) : [],
		);
		const attrWrites = decoded.filter(
			(c) => c.op === MUTATION_OP.SET_ATTR && c.name === 'data-k',
		);
		const textWrites = decoded.filter((c) => c.op === MUTATION_OP.SET_TEXT);

		assert.equal(attrWrites.length, 1);
		assert.equal(attrWrites[0].value, '3');
		assert.equal(textWrites.length, 1);
		assert.equal(textWrites[0].text, 'c');

		runtime.dispose();
	});
});
