import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualEvent,
				VirtualEventTarget,
			} from './src/vdom/VirtualDOM.ts';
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

const { VirtualEvent, VirtualEventTarget } = mod;

describe('src/vdom/VirtualDOM.ts VirtualEventTarget AbortSignal and dedup index behavioral', () => {
	test('honors pre-aborted and live AbortSignal for capture and bubble listeners', () => {
		const target = new VirtualEventTarget();
		const preAborted = new AbortController();
		preAborted.abort();
		let preCalls = 0;
		target.addEventListener(
			'ping',
			() => {
				preCalls += 1;
			},
			{ signal: preAborted.signal },
		);

		const live = new AbortController();
		let liveCalls = 0;
		target.addEventListener(
			'ping',
			() => {
				liveCalls += 1;
			},
			{ capture: true, signal: live.signal },
		);

		target.dispatchEvent(new VirtualEvent('ping'));
		assert.equal(preCalls, 0);
		assert.equal(liveCalls, 1);

		live.abort();
		target.dispatchEvent(new VirtualEvent('ping'));
		assert.equal(liveCalls, 1);
	});

	test('deduplicates past 16-listener index threshold and allows re-adding after removeEventListener', () => {
		const target = new VirtualEventTarget();
		const log = [];
		const listeners = [];
		for (let i = 0; i < 20; i++) {
			const fn = () => log.push(i);
			listeners.push(fn);
			target.addEventListener('tick', fn);
		}
		// Duplicate bubble registration is ignored, capture registration is separate.
		target.addEventListener('tick', listeners[5]);
		target.addEventListener('tick', listeners[5], { capture: true });
		target.dispatchEvent(new VirtualEvent('tick'));
		assert.equal(log.length, 21);
		assert.equal(log.filter((n) => n === 5).length, 2);

		// Removing bubble listener allows re-adding it cleanly.
		log.length = 0;
		target.removeEventListener('tick', listeners[5]);
		target.dispatchEvent(new VirtualEvent('tick'));
		assert.equal(log.length, 20);
		assert.equal(log.filter((n) => n === 5).length, 1);

		log.length = 0;
		target.addEventListener('tick', listeners[5]);
		target.dispatchEvent(new VirtualEvent('tick'));
		assert.equal(log.length, 21);
	});
});
