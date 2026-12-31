import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualMutationObserver,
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

const { VirtualDocument, VirtualMutationObserver } = mod;

describe('src/vdom/VirtualDOM.ts VirtualMutationObserver guards and lifecycle behavioral', () => {
	test('observe() rejects invalid option combinations and infers attributes/characterData when omitted', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		const mo = new VirtualMutationObserver(() => {});

		assert.throws(() => mo.observe(el, {}), TypeError);
		assert.throws(
			() => mo.observe(el, { attributes: false, attributeOldValue: true }),
			TypeError,
		);
		assert.throws(
			() => mo.observe(el, { attributes: false, attributeFilter: ['id'] }),
			TypeError,
		);
		assert.throws(
			() =>
				mo.observe(el, { characterData: false, characterDataOldValue: true }),
			TypeError,
		);

		// Omitting attributes with attributeFilter enables attribute observation.
		mo.observe(el, { attributeFilter: ['DATA-K'] });
		el.setAttribute('data-k', '1');
		el.setAttribute('other', '2');
		const recs = mo.takeRecords();
		assert.equal(recs.length, 1);
		assert.equal(recs[0].attributeName, 'data-k');
		assert.deepEqual(mo.takeRecords(), []);

		// Re-observing the same target replaces the previous registration.
		mo.observe(el, { attributes: true, attributeOldValue: true });
		el.setAttribute('other', '3');
		const replaced = mo.takeRecords();
		assert.equal(replaced.length, 1);
		assert.equal(replaced[0].attributeName, 'other');
		assert.equal(replaced[0].oldValue, '2');
		mo.disconnect();
	});

	test('suppresses queued microtask callback after disconnect() or document dispose()', async () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		let calls = 0;
		const mo = new VirtualMutationObserver(() => {
			calls += 1;
		});
		mo.observe(el, { attributes: true });

		el.setAttribute('a', '1');
		mo.disconnect();
		await new Promise((resolve) => queueMicrotask(resolve));
		assert.equal(calls, 0);

		mo.observe(el, { attributes: true });
		el.setAttribute('b', '2');
		doc.dispose();
		await new Promise((resolve) => queueMicrotask(resolve));
		assert.equal(calls, 0);
	});
});
