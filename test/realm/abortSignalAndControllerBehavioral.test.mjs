import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualAbortSignal,
				VirtualAbortController,
			} from './src/vdom/mdnDomCore.ts';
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

const { VirtualAbortSignal, VirtualAbortController } = mod;

describe('src/vdom/mdnDomCore.ts VirtualAbortSignal and VirtualAbortController behavioral', () => {
	test('abort fires onabort then listeners once with AbortError or custom reason', () => {
		const ac = new VirtualAbortController();
		const order = [];
		ac.signal.onabort = () => order.push('onabort');
		ac.signal.addEventListener('abort', () => order.push('listener'));

		assert.equal(ac.signal.aborted, false);
		ac.signal.throwIfAborted();

		ac.abort();
		ac.abort('ignored-second');
		assert.equal(ac.signal.aborted, true);
		assert.equal(ac.signal.reason.name, 'AbortError');
		assert.deepEqual(order, ['onabort', 'listener']);
		assert.throws(
			() => ac.signal.throwIfAborted(),
			(err) => err.name === 'AbortError',
		);

		const custom = VirtualAbortSignal.abort('stop-now');
		assert.equal(custom.aborted, true);
		assert.equal(custom.reason, 'stop-now');
	});

	test('VirtualAbortSignal.any and timeout handle validation, already-aborted, and first-winner', async () => {
		assert.throws(() => VirtualAbortSignal.timeout(-1), TypeError);
		assert.throws(() => VirtualAbortSignal.timeout(NaN), TypeError);

		const pre = VirtualAbortSignal.abort('already');
		const c1 = new VirtualAbortController();
		const anyPre = VirtualAbortSignal.any([c1.signal, pre]);
		assert.equal(anyPre.aborted, true);
		assert.equal(anyPre.reason, 'already');

		const a = new VirtualAbortController();
		const b = new VirtualAbortController();
		const anyLive = VirtualAbortSignal.any([a.signal, b.signal]);
		let hits = 0;
		anyLive.addEventListener('abort', () => {
			hits += 1;
		});
		b.abort('b-won');
		a.abort('a-late');
		assert.equal(anyLive.aborted, true);
		assert.equal(anyLive.reason, 'b-won');
		assert.equal(hits, 1);

		const timed = VirtualAbortSignal.timeout(5);
		await new Promise((resolve) => {
			timed.addEventListener('abort', resolve);
		});
		assert.equal(timed.aborted, true);
		assert.equal(timed.reason.name, 'TimeoutError');
	});
});
