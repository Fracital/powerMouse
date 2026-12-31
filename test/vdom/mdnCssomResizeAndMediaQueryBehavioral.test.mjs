import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualMediaQueryList,
				VirtualResizeObserver,
			} from './src/vdom/mdnCssomObservers.ts';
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

const { VirtualDocument, VirtualMediaQueryList, VirtualResizeObserver } = mod;

describe('src/vdom/mdnCssomObservers.ts VirtualMediaQueryList and VirtualResizeObserver behavioral', () => {
	test('VirtualMediaQueryList fires onchange and listeners only when match state changes', () => {
		const mql = new VirtualMediaQueryList('(min-width: 800px)', {
			width: 1024,
			height: 768,
			colorScheme: 'light',
			mediaType: 'screen',
		});
		assert.equal(mql.matches, true);

		const seenOnchange = [];
		const seenListener = [];
		const listener = (ev) => seenListener.push(ev.matches);
		mql.onchange = (ev) => seenOnchange.push(ev.matches);
		mql.addListener(listener);

		// Same result: no change event.
		assert.equal(mql.evaluate({ width: 900, height: 768 }), true);
		assert.deepEqual(seenOnchange, []);
		assert.deepEqual(seenListener, []);

		// Flips to false.
		assert.equal(mql.evaluate({ width: 600, height: 768 }), false);
		assert.deepEqual(seenOnchange, [false]);
		assert.deepEqual(seenListener, [false]);

		// Remove listener and flip back to true.
		mql.removeListener(listener);
		assert.equal(mql.evaluate({ width: 1200, height: 768 }), true);
		assert.deepEqual(seenOnchange, [false, true]);
		assert.deepEqual(seenListener, [false]);
	});

	test('VirtualResizeObserver guards callback, deduplicates unchanged sizes, and handles batch maps', () => {
		assert.throws(() => new VirtualResizeObserver(null), TypeError);

		const doc = new VirtualDocument();
		const elA = doc.createElement('div');
		const elB = doc.createElement('div');
		const calls = [];
		const ro = new VirtualResizeObserver((entries, obs) => {
			calls.push({ count: entries.length, obs, entries });
		});

		ro.observe(elA);
		ro.observe(elB);
		ro.notifyResize(elA, { width: 100, height: 50 }, 2);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].obs, ro);
		assert.equal(calls[0].entries[0].contentRect.width, 100);
		assert.equal(calls[0].entries[0].contentRect.height, 50);

		// Same size: suppressed.
		ro.notifyResize(elA, { width: 100, height: 50 }, 2);
		assert.equal(calls.length, 1);

		// Batch update with one changed target and one unchanged.
		const batch = new Map([
			[elA, { width: 100, height: 50 }],
			[elB, { width: 200, height: 80 }],
		]);
		ro.notifyResize(batch, undefined, 1);
		assert.equal(calls.length, 2);
		assert.equal(calls[1].count, 1);
		assert.equal(calls[1].entries[0].target, elB);

		ro.unobserve(elA);
		ro.notifyResize(elA, { width: 300, height: 90 });
		assert.equal(calls.length, 2);

		ro.disconnect();
		ro.notifyResize(elB, { width: 400, height: 120 });
		assert.equal(calls.length, 2);
	});
});
