import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualEvent,
				VirtualCustomEvent,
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

const { VirtualDocument, VirtualEvent, VirtualCustomEvent } = mod;

describe('src/vdom/VirtualDOM.ts dispatchEvent guards, detail sync, and shadow composition behavioral', () => {
	test('throws TypeError on non-event and InvalidStateError on recursive re-dispatch', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		assert.throws(() => el.dispatchEvent(null), TypeError);

		let caught = null;
		el.addEventListener('loop', (ev) => {
			try {
				el.dispatchEvent(ev);
			} catch (err) {
				caught = err;
			}
		});
		el.dispatchEvent(new VirtualEvent('loop'));
		assert.equal(caught?.name, 'InvalidStateError');
	});

	test('syncs pointerLockElement and fullscreenElement from event detail and respects composed across shadow root', () => {
		const doc = new VirtualDocument();
		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });
		const inner = doc.createElement('span');
		sr.appendChild(inner);
		doc.appendChild(host);

		doc.dispatchEvent(
			new VirtualCustomEvent('pointerlockchange', {
				detail: { pointerLockNodeId: host.nodeId },
			}),
		);
		assert.equal(doc._pointerLockElement, host);
		doc.dispatchEvent(
			new VirtualCustomEvent('pointerlockchange', {
				detail: { pointerLockNodeId: null },
			}),
		);
		assert.equal(doc._pointerLockElement, null);

		doc.dispatchEvent(
			new VirtualCustomEvent('fullscreenchange', {
				detail: { fullscreenNodeId: host.nodeId },
			}),
		);
		assert.equal(doc._fullscreenElement, host);
		doc.dispatchEvent(
			new VirtualCustomEvent('fullscreenchange', {
				detail: { fullscreenNodeId: 999999 },
			}),
		);
		assert.equal(doc._fullscreenElement, null);

		const seen = [];
		host.addEventListener('ping', (ev) => seen.push(`host:${ev.composed}`));
		sr.addEventListener('ping', (ev) => seen.push(`sr:${ev.composed}`));

		inner.dispatchEvent(
			new VirtualEvent('ping', { bubbles: true, composed: false }),
		);
		assert.deepEqual(seen, ['sr:false']);

		seen.length = 0;
		inner.dispatchEvent(
			new VirtualEvent('ping', { bubbles: true, composed: true }),
		);
		assert.deepEqual(seen, ['sr:true', 'host:true']);
	});
});
