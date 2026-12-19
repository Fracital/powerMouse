import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MUTATION_OP, ViewportHost, WorkerPool } from '../../dist/vdom.mjs';

function flushMicrotasks(turns = 4) {
	let p = Promise.resolve();
	for (let i = 0; i < turns; i++) {
		p = p.then(() => undefined);
	}
	return p;
}

function makeFakeWorker() {
	let terminated = false;
	return {
		get terminated() {
			return terminated;
		},
		postMessage() {},
		terminate() {
			terminated = true;
		},
	};
}

function createHostEnv({ withConstructedSheets = false } = {}) {
	const makeStyle = () => {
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

	const makeElement = (tag) => {
		const attrs = new Map();
		const children = [];
		const el = {
			nodeType: 1,
			tagName: String(tag).toUpperCase(),
			localName: String(tag).toLowerCase(),
			className: '',
			style: makeStyle(),
			textContent: '',
			parentNode: null,
			isConnected: true,
			childNodes: children,
			rectCalls: 0,
			setAttribute(k, v) {
				attrs.set(k, String(v));
			},
			removeAttribute(k) {
				attrs.delete(k);
			},
			getAttribute(k) {
				return attrs.has(k) ? attrs.get(k) : null;
			},
			hasAttribute(k) {
				return attrs.has(k);
			},
			appendChild(child) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = el;
				children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = el;
				const idx = ref ? children.indexOf(ref) : -1;
				if (idx === -1) children.push(child);
				else children.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = children.indexOf(child);
				if (idx !== -1) children.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			getBoundingClientRect() {
				el.rectCalls++;
				return { x: 0, y: 0, left: 0, top: 0, width: 100, height: 40 };
			},
			addEventListener() {},
			removeEventListener() {},
		};
		return el;
	};

	const makeText = (data) => ({
		nodeType: 3,
		textContent: String(data),
		parentNode: null,
		appendChild(c) {
			return c;
		},
		insertBefore(c) {
			return c;
		},
		removeChild(c) {
			return c;
		},
	});

	let adoptedSetCount = 0;
	let adoptedValue = [];
	const shadowChildren = [];
	const shadowRoot = {
		mode: 'closed',
		get firstChild() {
			return shadowChildren[0] ?? null;
		},
		appendChild(child) {
			child.parentNode = shadowRoot;
			shadowChildren.push(child);
			return child;
		},
		removeChild(child) {
			const idx = shadowChildren.indexOf(child);
			if (idx !== -1) shadowChildren.splice(idx, 1);
			child.parentNode = null;
			return child;
		},
		addEventListener() {},
		removeEventListener() {},
	};

	if (withConstructedSheets) {
		Object.defineProperty(shadowRoot, 'adoptedStyleSheets', {
			configurable: true,
			enumerable: true,
			get() {
				return adoptedValue;
			},
			set(next) {
				adoptedSetCount++;
				adoptedValue = next;
			},
		});
	}

	const hostDoc = {
		createElement: makeElement,
		createTextNode: makeText,
		addEventListener() {},
		removeEventListener() {},
	};

	const hostEl = {
		ownerDocument: hostDoc,
		attachShadow() {
			return shadowRoot;
		},
	};

	return {
		hostDoc,
		hostEl,
		shadowRoot,
		getAdoptedSetCount: () => adoptedSetCount,
	};
}

describe('w22 perf turbo', () => {
	it('auto-replenishes a standby worker on claim via microtask', async () => {
		const created = [];
		const pool = new WorkerPool({
			maxActiveWorkers: 4,
			workerFactory() {
				const w = makeFakeWorker();
				created.push(w);
				return w;
			},
		});

		assert.equal(pool.prewarm(1), 1);
		assert.equal(pool.standbyWorkerCount, 1);
		assert.equal(created.length, 1);

		const t1 = pool.acquire('tab-1', 'https://one.example');
		assert.equal(pool.activeWorkerCount, 1);
		assert.equal(pool.standbyWorkerCount, 0);
		assert.equal(
			created.length,
			1,
			'claim must reuse prewarmed standby worker',
		);

		await flushMicrotasks();
		assert.equal(pool.standbyWorkerCount, 1, 'standby must auto-replenish');
		assert.equal(created.length, 2);

		const t2 = pool.acquire('tab-2', 'https://two.example');
		assert.equal(pool.activeWorkerCount, 2);
		assert.equal(pool.standbyWorkerCount, 0);
		assert.equal(
			created.length,
			2,
			'second claim must hit replenished warm worker',
		);

		await flushMicrotasks();
		assert.equal(pool.standbyWorkerCount, 1);
		assert.equal(created.length, 3);

		t1.dispose();
		t2.dispose();
		pool.dispose();
	});

	it('replenishes multiple standby workers after back-to-back claims', async () => {
		const created = [];
		const pool = new WorkerPool({
			maxActiveWorkers: 6,
			workerFactory() {
				const w = makeFakeWorker();
				created.push(w);
				return w;
			},
		});

		assert.equal(pool.prewarm(2), 2);
		assert.equal(pool.standbyWorkerCount, 2);
		assert.equal(created.length, 2);

		pool.acquire('tab-1', 'https://a.example');
		pool.acquire('tab-2', 'https://b.example');
		assert.equal(pool.standbyWorkerCount, 0);
		assert.equal(created.length, 2);

		await flushMicrotasks();
		assert.equal(pool.standbyWorkerCount, 2);
		assert.equal(created.length, 4);

		pool.dispose();
	});

	it('respects maxActiveWorkers bound when auto-replenishing', async () => {
		const created = [];
		const pool = new WorkerPool({
			maxActiveWorkers: 2,
			workerFactory() {
				const w = makeFakeWorker();
				created.push(w);
				return w;
			},
		});

		assert.equal(pool.prewarm(2), 2);
		assert.equal(created.length, 2);

		pool.acquire('tab-1', 'https://a.example');
		await flushMicrotasks();
		assert.equal(pool.activeWorkerCount, 1);
		assert.equal(pool.standbyWorkerCount, 1);
		assert.equal(created.length, 2, 'must not exceed maxActiveWorkers');

		pool.acquire('tab-2', 'https://b.example');
		await flushMicrotasks();
		assert.equal(pool.activeWorkerCount, 2);
		assert.equal(pool.standbyWorkerCount, 0);
		assert.equal(created.length, 2, 'must not spawn past maxActiveWorkers');

		pool.dispose();
	});

	it('does not leak a replenished worker if dispose() runs before the microtask', async () => {
		const created = [];
		const pool = new WorkerPool({
			maxActiveWorkers: 4,
			workerFactory() {
				const w = makeFakeWorker();
				created.push(w);
				return w;
			},
		});

		assert.equal(pool.prewarm(1), 1);
		pool.acquire('tab-1', 'https://a.example');
		pool.dispose();

		await flushMicrotasks();
		assert.equal(pool.standbyWorkerCount, 0);
		assert.equal(created.length, 1);
		assert.equal(pool.getStats().terminatedWorkerCount, 1);
		assert.equal(created[0].terminated, true);
	});

	it('skips getBoundingClientRect() in syncDirtyLayouts() when node.isConnected === false', () => {
		const env = createHostEnv();
		const host = new ViewportHost(env.hostEl, {
			instanceId: 'w22-layout',
			hostDocument: env.hostDoc,
			onLayoutSync() {},
			scheduleFrame: () => 1,
			cancelFrame() {},
		});

		host.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'body' },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'div' },
			{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
			{ op: MUTATION_OP.APPEND, parentId: 2, childId: 3 },
		]);
		host.flush();

		const hostNode = host.getNode(3);
		assert.ok(hostNode, 'host node should exist for mounted element');

		// Simulate a detached subtree where parentNode is still set, but isConnected is false.
		hostNode.isConnected = false;
		hostNode.rectCalls = 0;
		host.dirtyLayoutNodeIds.add(3);
		host.syncDirtyLayouts(true);
		assert.equal(
			hostNode.rectCalls,
			0,
			'disconnected node must skip getBoundingClientRect()',
		);

		// Connected node should still be measured.
		hostNode.isConnected = true;
		hostNode.rectCalls = 0;
		host.dirtyLayoutNodeIds.add(3);
		host.syncDirtyLayouts(true);
		assert.equal(hostNode.rectCalls, 1, 'connected node should be measured');

		host.dispose();
	});

	it('skips redundant shadowRoot.adoptedStyleSheets reassignment when ordered refs are identical', () => {
		const OrigCSSStyleSheet = globalThis.CSSStyleSheet;
		class FakeCSSStyleSheet {
			constructor() {
				this.cssText = '';
			}
			replaceSync(css) {
				this.cssText = String(css);
			}
		}
		globalThis.CSSStyleSheet = FakeCSSStyleSheet;
		try {
			const env = createHostEnv({ withConstructedSheets: true });
			const host = new ViewportHost(env.hostEl, {
				instanceId: 'w22-sheets',
				hostDocument: env.hostDoc,
				scheduleFrame: () => 1,
				cancelFrame() {},
			});
			const initialSets = env.getAdoptedSetCount();
			assert.ok(
				initialSets >= 1,
				'initial mount should assign adoptedStyleSheets',
			);

			// Updating an existing sheet re-runs replaceSync in place; sheet reference order is identical.
			host.dirtySheetIds.add('__host_reset__');
			host.syncStyleSheets();
			assert.equal(
				env.getAdoptedSetCount(),
				initialSets,
				'identical ordered CSSStyleSheet array must not reassign adoptedStyleSheets',
			);

			// Adding a new sheet changes the list length -> must reassign once.
			host.sheets.set('s1', '.box { color: red; }');
			host.dirtySheetIds.add('s1');
			host.syncStyleSheets();
			assert.equal(
				env.getAdoptedSetCount(),
				initialSets + 1,
				'new sheet should trigger adoptedStyleSheets assignment',
			);

			// Marking the same sheet dirty again must not reassign adoptedStyleSheets.
			host.sheets.set('s1', '.box { color: blue; }');
			host.dirtySheetIds.add('s1');
			host.syncStyleSheets();
			assert.equal(
				env.getAdoptedSetCount(),
				initialSets + 1,
				'same ordered refs must skip redundant adoptedStyleSheets assignment',
			);

			host.dispose();
		} finally {
			globalThis.CSSStyleSheet = OrigCSSStyleSheet;
		}
	});
});
