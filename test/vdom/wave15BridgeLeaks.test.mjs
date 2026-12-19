import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}wave15-bridge-leaks-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/index.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { VirtualDocument, installWorkerDomGlobals } = await import(
	pathToFileURL(bundlePath).href
);

function makeRect(width, height) {
	return {
		x: 0,
		y: 0,
		top: 0,
		left: 0,
		right: width,
		bottom: height,
		width,
		height,
	};
}

function createFakeTimers() {
	let nextId = 1;
	const timeouts = new Map();
	const intervals = new Map();
	const rafs = new Map();
	const clearedTimeouts = [];
	const clearedIntervals = [];
	const cancelledRafs = [];

	return {
		timeouts,
		intervals,
		rafs,
		clearedTimeouts,
		clearedIntervals,
		cancelledRafs,
		setTimeout(fn, delay) {
			const id = nextId++;
			timeouts.set(id, { fn, delay });
			return id;
		},
		clearTimeout(id) {
			clearedTimeouts.push(id);
			timeouts.delete(id);
		},
		setInterval(fn, delay) {
			const id = nextId++;
			intervals.set(id, { fn, delay });
			return id;
		},
		clearInterval(id) {
			clearedIntervals.push(id);
			intervals.delete(id);
		},
		requestAnimationFrame(cb) {
			const id = nextId++;
			rafs.set(id, cb);
			return id;
		},
		cancelAnimationFrame(id) {
			cancelledRafs.push(id);
			rafs.delete(id);
		},
		fireTimeout(id) {
			const entry = timeouts.get(id);
			if (!entry) return false;
			timeouts.delete(id);
			entry.fn();
			return true;
		},
		fireInterval(id) {
			const entry = intervals.get(id);
			if (!entry) return false;
			entry.fn();
			return true;
		},
		fireRaf(id, ts = 16) {
			const cb = rafs.get(id);
			if (!cb) return false;
			rafs.delete(id);
			cb(ts);
			return true;
		},
	};
}

const flushMicrotasks = async (turns = 4) => {
	for (let i = 0; i < turns; i++) {
		await Promise.resolve();
	}
};

function createDocWithBody() {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return doc;
}

describe('Wave 15 WorkerDomBridge leaks & observer polling', () => {
	test('detached zero-sized ResizeObserver target stops quiet-frame polling', async () => {
		const doc = createDocWithBody();
		const target = {};
		const rects = new Map();
		const reads = new Map();
		doc.setGeometryReader((nodeId) => {
			reads.set(nodeId, (reads.get(nodeId) ?? 0) + 1);
			return rects.get(nodeId) ?? makeRect(0, 0);
		});

		const handle = installWorkerDomGlobals(target, {
			doc,
			url: 'https://example.test/',
			viewport: { width: 800, height: 600 },
		});

		try {
			const zeroEl = doc.createElement('div');
			const healthyEl = doc.createElement('div');
			const ioEl = doc.createElement('div');
			doc.body.appendChild(zeroEl);
			doc.body.appendChild(healthyEl);
			doc.body.appendChild(ioEl);

			rects.set(zeroEl.nodeId, makeRect(0, 0));
			rects.set(healthyEl.nodeId, makeRect(200, 100));
			rects.set(ioEl.nodeId, makeRect(100, 100));

			const roZero = new target.ResizeObserver(() => {});
			const roHealthy = new target.ResizeObserver(() => {});
			const io = new target.IntersectionObserver(() => {});

			roZero.observe(zeroEl);
			roHealthy.observe(healthyEl);
			io.observe(ioEl);

			await flushMicrotasks();

			// Detach the zero-sized target. On a quiet frame (no layoutVer change),
			// _hasZeroSizedTargets() should prune it and poll nothing.
			doc.body.removeChild(zeroEl);
			await flushMicrotasks();

			// Reset counters after initial observation, removal flush, and baseline poll.
			await new Promise((r) => setTimeout(r, 150));
			reads.clear();

			// Wait past one 120ms poll interval without mutating layout.
			await new Promise((r) => setTimeout(r, 170));

			assert.equal(
				reads.get(zeroEl.nodeId) ?? 0,
				0,
				'detached zero-sized target must not be polled',
			);
			assert.equal(
				reads.get(healthyEl.nodeId) ?? 0,
				0,
				'unrelated ResizeObserver target must not be polled on quiet frame',
			);
			assert.equal(
				reads.get(ioEl.nodeId) ?? 0,
				0,
				'IntersectionObserver target must not be polled on quiet frame',
			);
		} finally {
			handle.dispose();
		}
	});

	test('quiet-frame zero-sized poll only checks connected zeroSizedTargets and stops once sized', async () => {
		const doc = createDocWithBody();
		const target = {};
		const rects = new Map();
		const reads = new Map();
		doc.setGeometryReader((nodeId) => {
			reads.set(nodeId, (reads.get(nodeId) ?? 0) + 1);
			return rects.get(nodeId) ?? makeRect(0, 0);
		});

		const handle = installWorkerDomGlobals(target, {
			doc,
			url: 'https://example.test/',
			viewport: { width: 800, height: 600 },
		});

		try {
			const zeroEl = doc.createElement('div');
			const healthySiblingEl = doc.createElement('div');
			const healthyOtherEl = doc.createElement('div');
			const ioEl = doc.createElement('div');
			doc.body.appendChild(zeroEl);
			doc.body.appendChild(healthySiblingEl);
			doc.body.appendChild(healthyOtherEl);
			doc.body.appendChild(ioEl);

			rects.set(zeroEl.nodeId, makeRect(0, 0));
			rects.set(healthySiblingEl.nodeId, makeRect(120, 40));
			rects.set(healthyOtherEl.nodeId, makeRect(200, 100));
			rects.set(ioEl.nodeId, makeRect(100, 100));

			const zeroEvents = [];
			const roMixed = new target.ResizeObserver((entries) => {
				for (const e of entries) {
					zeroEvents.push({
						id: e.target.nodeId,
						w: e.contentRect.width,
						h: e.contentRect.height,
					});
				}
			});
			const roHealthy = new target.ResizeObserver(() => {});
			const io = new target.IntersectionObserver(() => {});

			roMixed.observe(zeroEl);
			roMixed.observe(healthySiblingEl);
			roHealthy.observe(healthyOtherEl);
			io.observe(ioEl);

			await flushMicrotasks();
			// Let the baseline poll settle so lastObserverPollVersion matches doc._layoutMutationVersion.
			await new Promise((r) => setTimeout(r, 150));
			zeroEvents.length = 0;
			reads.clear();

			// Wait for one quiet-frame poll (120ms interval).
			await new Promise((r) => setTimeout(r, 170));

			assert.ok(
				(reads.get(zeroEl.nodeId) ?? 0) >= 1,
				'connected zero-sized target should be polled on quiet frame',
			);
			assert.equal(
				reads.get(healthySiblingEl.nodeId) ?? 0,
				0,
				'non-zero sibling in same ResizeObserver must not be polled on quiet frame',
			);
			assert.equal(
				reads.get(healthyOtherEl.nodeId) ?? 0,
				0,
				'unrelated ResizeObserver target must not be polled on quiet frame',
			);
			assert.equal(
				reads.get(ioEl.nodeId) ?? 0,
				0,
				'IntersectionObserver target must not be polled on quiet frame',
			);

			// Now let zeroEl become non-zero without a layout mutation.
			rects.set(zeroEl.nodeId, makeRect(50, 30));
			await new Promise((r) => setTimeout(r, 170));

			assert.ok(
				zeroEvents.some(
					(e) => e.id === zeroEl.nodeId && e.w === 50 && e.h === 30,
				),
				'zero-sized target transition to non-zero should fire callback',
			);

			// Once non-zero, quiet frames should stop polling it.
			reads.clear();
			await new Promise((r) => setTimeout(r, 170));
			assert.equal(
				reads.get(zeroEl.nodeId) ?? 0,
				0,
				'target should stop being polled once it becomes non-zero',
			);
		} finally {
			handle.dispose();
		}
	});

	test('pre-existing target setTimeout/setInterval/rAF are wrapped, tracked, and cancelled on dispose()', () => {
		const doc = new VirtualDocument();
		const fake = createFakeTimers();
		const target = {
			setTimeout: fake.setTimeout,
			clearTimeout: fake.clearTimeout,
			setInterval: fake.setInterval,
			clearInterval: fake.clearInterval,
			requestAnimationFrame: fake.requestAnimationFrame,
			cancelAnimationFrame: fake.cancelAnimationFrame,
		};

		const handle = installWorkerDomGlobals(target, {
			doc,
			url: 'https://example.test/',
		});

		assert.notEqual(
			target.setTimeout,
			fake.setTimeout,
			'setTimeout should be wrapped even when already defined on target',
		);
		assert.notEqual(
			target.setInterval,
			fake.setInterval,
			'setInterval should be wrapped even when already defined on target',
		);
		assert.notEqual(
			target.requestAnimationFrame,
			fake.requestAnimationFrame,
			'requestAnimationFrame should be wrapped even when already defined on target',
		);

		let timeoutFired = 0;
		let intervalFired = 0;
		let rafFired = 0;

		const tid = target.setTimeout(() => {
			timeoutFired++;
		}, 10);
		const iid = target.setInterval(() => {
			intervalFired++;
		}, 10);
		const rid = target.requestAnimationFrame(() => {
			rafFired++;
		});

		// Verify callbacks work while active via delegated native/mock functions.
		assert.equal(fake.timeouts.has(tid), true);
		assert.equal(fake.intervals.has(iid), true);
		assert.equal(fake.rafs.has(rid), true);

		const tid2 = target.setTimeout(() => {
			timeoutFired++;
		}, 20);
		fake.fireTimeout(tid);
		assert.equal(timeoutFired, 1);

		const rid2 = target.requestAnimationFrame(() => {
			rafFired++;
		});
		fake.fireRaf(rid, 32);
		assert.equal(rafFired, 1);

		// Dispose should cancel all remaining tracked timers, intervals, and rAFs.
		handle.dispose();

		assert.ok(
			fake.clearedTimeouts.includes(tid2),
			'pending timeout must be cleared via captured native clearTimeout on dispose()',
		);
		assert.ok(
			fake.clearedIntervals.includes(iid),
			'pending interval must be cleared via captured native clearInterval on dispose()',
		);
		assert.ok(
			fake.cancelledRafs.includes(rid2),
			'pending rAF must be cancelled via captured native cancelAnimationFrame on dispose()',
		);
		assert.equal(fake.timeouts.size, 0);
		assert.equal(fake.intervals.size, 0);
		assert.equal(fake.rafs.size, 0);

		// Calling after dispose must be a no-op and return 0.
		assert.equal(
			target.setTimeout(() => {}, 10),
			0,
		);
		assert.equal(
			target.setInterval(() => {}, 10),
			0,
		);
		assert.equal(
			target.requestAnimationFrame(() => {}),
			0,
		);
		assert.equal(intervalFired, 0);
	});
});
