import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualIntersectionObserver } from './src/vdom/mdnCssomObservers.ts';
			export { VirtualDOMRect } from './src/vdom/mdnDomCore.ts';
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDOMRect, VirtualDocument, VirtualIntersectionObserver } = mod;

describe('src/vdom/mdnCssomObservers.ts VirtualIntersectionObserver behavioral', () => {
	test('validates callback and thresholds, sorts and freezes thresholds, and formats rootMargin', () => {
		assert.throws(() => new VirtualIntersectionObserver(null), TypeError);
		assert.throws(
			() => new VirtualIntersectionObserver(() => {}, { threshold: 1.5 }),
			RangeError,
		);
		assert.throws(
			() => new VirtualIntersectionObserver(() => {}, { threshold: -0.1 }),
			RangeError,
		);

		const io = new VirtualIntersectionObserver(() => {}, {
			rootMargin: '10px 20px',
			threshold: [1, 0, 0.5],
		});
		assert.deepEqual(io.thresholds, [0, 0.5, 1]);
		assert.equal(Object.isFrozen(io.thresholds), true);
		assert.equal(io.rootMargin, '10px 20px 10px 20px');
	});

	test('notifyLayout reports intersecting ratios, suppresses unchanged threshold, and supports defer/takeRecords', () => {
		const doc = new VirtualDocument();
		const target = doc.createElement('div');
		const rootRect = new VirtualDOMRect(0, 0, 100, 100);
		const batches = [];

		const io = new VirtualIntersectionObserver(
			(entries, obs) => {
				batches.push({ obs, entries });
			},
			{ threshold: [0, 0.5, 1] },
		);

		io.observe(target);
		// Fully inside root.
		io.notifyLayout(
			new Map([[target, new VirtualDOMRect(10, 10, 40, 40)]]),
			rootRect,
		);
		assert.equal(batches.length, 1);
		assert.equal(batches[0].obs, io);
		assert.equal(batches[0].entries[0].isIntersecting, true);
		assert.equal(batches[0].entries[0].intersectionRatio, 1);

		// Still fully inside root: suppressed.
		io.notifyLayout(
			new Map([[target, new VirtualDOMRect(20, 20, 40, 40)]]),
			rootRect,
		);
		assert.equal(batches.length, 1);

		// Half visible with defer: queued for takeRecords.
		io.notifyLayout(
			new Map([[target, new VirtualDOMRect(80, 0, 40, 40)]]),
			rootRect,
			{ defer: true },
		);
		assert.equal(batches.length, 1);
		const taken = io.takeRecords();
		assert.equal(taken.length, 1);
		assert.equal(taken[0].isIntersecting, true);
		assert.equal(taken[0].intersectionRatio, 0.5);
		assert.deepEqual(io.takeRecords(), []);

		// Outside root after unobserve: suppressed.
		io.unobserve(target);
		io.notifyLayout(
			new Map([[target, new VirtualDOMRect(500, 500, 40, 40)]]),
			rootRect,
		);
		assert.equal(batches.length, 1);

		io.disconnect();
		assert.deepEqual(io.takeRecords(), []);
	});
});
