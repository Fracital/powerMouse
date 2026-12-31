import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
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

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts pointer capture behavioral', () => {
	test('dispatches got/lostpointercapture, transfers across elements, and truncates pointerId', () => {
		const doc = new VirtualDocument();
		const a = doc.createElement('div');
		const b = doc.createElement('div');
		const log = [];

		for (const [label, el] of [
			['a', a],
			['b', b],
		]) {
			el.addEventListener('gotpointercapture', (ev) =>
				log.push(`${label}:got:${ev.pointerId}`),
			);
			el.addEventListener('lostpointercapture', (ev) =>
				log.push(`${label}:lost:${ev.pointerId}`),
			);
		}

		assert.equal(a.hasPointerCapture(7), false);
		a.releasePointerCapture(7);
		assert.deepEqual(log, []);

		a.setPointerCapture(7.9);
		a.setPointerCapture(7);
		assert.equal(a.hasPointerCapture(7), true);
		assert.equal(a.hasPointerCapture(7.2), true);
		assert.deepEqual(log, ['a:got:7']);

		// Transferring capture releases a before capturing on b.
		b.setPointerCapture(7);
		assert.equal(a.hasPointerCapture(7), false);
		assert.equal(b.hasPointerCapture(7), true);
		assert.deepEqual(log, ['a:got:7', 'a:lost:7', 'b:got:7']);

		b.releasePointerCapture(7);
		b.releasePointerCapture(7);
		assert.equal(b.hasPointerCapture(7), false);
		assert.deepEqual(log, ['a:got:7', 'a:lost:7', 'b:got:7', 'b:lost:7']);
	});

	test('routes pointer capture through document hooks when installed', () => {
		const doc = new VirtualDocument();
		const a = doc.createElement('div');
		const calls = [];
		let events = 0;

		doc._onSetPointerCapture = (el, id) => calls.push(['set', el, id]);
		doc._onReleasePointerCapture = (el, id) => calls.push(['rel', el, id]);
		a.addEventListener('gotpointercapture', () => {
			events += 1;
		});
		a.addEventListener('lostpointercapture', () => {
			events += 1;
		});

		a.setPointerCapture(3);
		a.releasePointerCapture(3);
		assert.equal(events, 0);
		assert.deepEqual(calls, [
			['set', a, 3],
			['rel', a, 3],
		]);
	});
});
