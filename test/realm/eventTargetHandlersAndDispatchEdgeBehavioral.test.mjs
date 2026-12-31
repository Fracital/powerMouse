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

describe('src/vdom/VirtualDOM.ts VirtualEventTarget handlers, snapshot, and dispatch edges behavioral', () => {
	test('inline handler returning false cancels non-error events but not error events', () => {
		const target = new VirtualEventTarget();
		target._setEventHandler('CLICK', () => false);
		const clickEv = new VirtualEvent('click', { cancelable: true });
		assert.equal(target.dispatchEvent(clickEv), false);
		assert.equal(clickEv.defaultPrevented, true);

		target._setEventHandler('error', () => false);
		const errEv = new VirtualEvent('error', { cancelable: true });
		assert.equal(target.dispatchEvent(errEv), true);
		assert.equal(errEv.defaultPrevented, false);

		target._setEventHandler('click', 'not-a-function');
		assert.equal(target._getEventHandler('click'), null);
	});

	test('isolates listener errors, honors stopImmediatePropagation, once, and _getEventListeners', () => {
		const target = new VirtualEventTarget();
		const log = [];
		const first = () => {
			log.push('first');
			throw new Error('boom');
		};
		const second = (ev) => {
			log.push('second');
			ev.stopImmediatePropagation();
		};
		const third = () => {
			log.push('third');
		};

		target.addEventListener('go', first, { once: true });
		target.addEventListener('go', second, { passive: true });
		target.addEventListener('go', third);
		target._setEventHandler('go', () => log.push('inline'));

		const snap = target._getEventListeners();
		assert.equal(snap.length, 3);
		assert.equal(snap[0].once, true);
		assert.equal(snap[1].passive, true);

		const origError = console.error;
		console.error = () => {};
		try {
			target.dispatchEvent(new VirtualEvent('go'));
		} finally {
			console.error = origError;
		}
		assert.deepEqual(log, ['first', 'second']);
		// once listener was removed before invocation.
		assert.equal(target._getEventListeners().length, 2);

		target._clearListeners();
		assert.equal(target._getEventListeners().length, 0);
		assert.equal(target._getEventHandler('go'), null);
	});
});
