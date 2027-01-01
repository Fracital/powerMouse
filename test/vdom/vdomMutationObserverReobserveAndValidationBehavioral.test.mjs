import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument, VirtualMutationObserver } from './src/vdom/VirtualDOM.ts';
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

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/VirtualDOM.ts MutationObserver validation and re-observe', () => {
	test('rejects invalid observe() option combinations with TypeError', () => {
		const { doc, body } = makeDoc();
		const target = doc.createElement('div');
		body.appendChild(target);
		const obs = new VirtualMutationObserver(() => {});

		assert.throws(() => obs.observe(target, {}), TypeError);
		assert.throws(
			() => obs.observe(target, { attributeOldValue: true, attributes: false }),
			TypeError,
		);
		assert.throws(
			() => obs.observe(target, { attributeFilter: ['id'], attributes: false }),
			TypeError,
		);
		assert.throws(
			() =>
				obs.observe(target, {
					characterDataOldValue: true,
					characterData: false,
				}),
			TypeError,
		);
	});

	test('re-observing the same target replaces previous options cleanly', () => {
		const { doc, body } = makeDoc();
		const target = doc.createElement('div');
		body.appendChild(target);
		const obs = new VirtualMutationObserver(() => {});

		obs.observe(target, { attributes: true, attributeFilter: ['data-a'] });
		target.setAttribute('data-a', '1');
		assert.equal(obs.takeRecords().length, 1);

		// Replace observation with only data-b.
		obs.observe(target, { attributes: true, attributeFilter: ['data-b'] });
		target.setAttribute('data-a', '2');
		target.setAttribute('data-b', '3');
		const recs = obs.takeRecords();
		assert.equal(recs.length, 1);
		assert.equal(recs[0].attributeName, 'data-b');
		obs.disconnect();
	});
});
