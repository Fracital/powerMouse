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

describe('src/vdom/VirtualDOM.ts attachShadow and requestPointerLock behavioral', () => {
	test('handles invalid mode, declarative hydration with matching mode, and NotSupportedError conflicts', () => {
		const doc = new VirtualDocument();
		const host = doc.createElement('div');

		assert.throws(() => host.attachShadow(null), TypeError);
		assert.throws(() => host.attachShadow({ mode: 'invalid' }), TypeError);

		const declarative = host.attachShadow({ mode: 'open', _declarative: true });
		declarative.appendChild(doc.createElement('span'));
		assert.equal(declarative._declarative, true);
		assert.equal(declarative.childNodes.length, 1);

		// Mismatched mode throws NotSupportedError and leaves declarative shadow intact.
		assert.throws(
			() => host.attachShadow({ mode: 'closed' }),
			(err) => err?.name === 'NotSupportedError',
		);
		assert.equal(declarative.childNodes.length, 1);

		// Matching mode clears children, clears _declarative, and reuses the shadow root.
		const hydrated = host.attachShadow({ mode: 'open' });
		assert.equal(hydrated, declarative);
		assert.equal(hydrated._declarative, false);
		assert.equal(hydrated.childNodes.length, 0);

		// Subsequent attachShadow now throws NotSupportedError.
		assert.throws(
			() => host.attachShadow({ mode: 'open' }),
			(err) => err?.name === 'NotSupportedError',
		);
	});

	test('requestPointerLock dispatches pointerlockchange or delegates to _onRequestPointerLock', async () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('canvas');
		let changes = 0;
		doc.addEventListener('pointerlockchange', () => {
			changes += 1;
		});

		await el.requestPointerLock();
		assert.equal(doc._pointerLockElement, el);
		assert.equal(changes, 1);

		let delegated = null;
		doc._onRequestPointerLock = (target, opts) => {
			delegated = { target, opts };
			return Promise.resolve();
		};
		await el.requestPointerLock({ unadjustedMovement: true });
		assert.equal(changes, 1);
		assert.deepEqual(delegated, {
			target: el,
			opts: { unadjustedMovement: true },
		});
	});
});
