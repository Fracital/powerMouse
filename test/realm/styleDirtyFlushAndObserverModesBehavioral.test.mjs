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

describe('src/vdom/VirtualDOM.ts style dirty flush and observer modes behavioral', () => {
	test('style observer mode 1 avoids duplicate records on flush and mode 2 flushes eagerly with oldValue', () => {
		const doc = new VirtualDocument();
		const el1 = doc.createElement('div');
		const obs1 = new VirtualMutationObserver(() => {});
		obs1.observe(el1, { attributes: true, attributeFilter: ['style'] });

		el1.style.setProperty('color', 'red');
		el1.style.setProperty('display', 'block');
		assert.equal(el1.style.length, 2);
		assert.equal(el1.style.item(0), 'color');
		assert.equal(el1.style.item(1), 'display');
		assert.equal(el1.style.item(2), '');
		assert.equal(obs1.takeRecords().length, 2);

		// Reading getAttribute('style') flushes the dirty attribute once without extra record for last notify.
		assert.equal(el1.getAttribute('style'), 'color: red; display: block;');
		assert.equal(obs1.takeRecords().length, 0);

		// Mode 2 (attributeOldValue: true) flushes eagerly so oldValue is preserved.
		const el2 = doc.createElement('div');
		el2.setAttribute('style', 'color: green;');
		const obs2 = new VirtualMutationObserver(() => {});
		obs2.observe(el2, {
			attributes: true,
			attributeFilter: ['style'],
			attributeOldValue: true,
		});
		el2.style.setProperty('color', 'blue');
		const recs = obs2.takeRecords();
		assert.equal(recs.length, 1);
		assert.equal(recs[0].attributeName, 'style');
		assert.equal(recs[0].oldValue, 'color: green;');
		assert.equal(el2.getAttribute('style'), 'color: blue;');
	});

	test('clearing all inline style properties removes the style attribute', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		el.style.setProperty('--CustomVar', '123');
		el.style.setProperty('COLOR', 'red');
		assert.equal(el.style.item(0), '--CustomVar');
		assert.equal(el.style.item(1), 'color');

		el.style.removeProperty('--CustomVar');
		el.style.removeProperty('color');
		assert.equal(el.style.length, 0);
		assert.equal(el.getAttribute('style'), null);
	});
});
