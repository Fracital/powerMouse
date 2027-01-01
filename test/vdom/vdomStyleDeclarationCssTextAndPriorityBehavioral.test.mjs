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

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/VirtualDOM.ts VirtualStyleDeclaration cssText and priority', () => {
	test('parses cssText, tracks length/item, updates via camelCase and removes properties', () => {
		const { doc, body } = makeDoc();
		const el = doc.createElement('div');
		body.appendChild(el);

		el.style.cssText =
			'color: red !important; background-color: blue; margin-top: 4px;';
		assert.equal(el.style.getPropertyValue('color'), 'red');
		assert.equal(el.style.getPropertyPriority('color'), 'important');
		assert.equal(el.style.getPropertyValue('background-color'), 'blue');
		assert.equal(el.style.getPropertyPriority('background-color'), '');
		assert.equal(el.style.backgroundColor, 'blue');
		assert.equal(el.style.length, 3);
		assert.ok(el.style.item(0));
		assert.equal(el.style.item(99), '');

		el.style.marginTop = '10px';
		assert.equal(el.style.getPropertyValue('margin-top'), '10px');

		const removed = el.style.removeProperty('background-color');
		assert.equal(removed, 'blue');
		assert.equal(el.style.getPropertyValue('background-color'), '');
		assert.equal(el.style.length, 2);

		// Replacing cssText clears previous properties.
		el.style.cssText = 'display: flex;';
		assert.equal(el.style.getPropertyValue('color'), '');
		assert.equal(el.style.getPropertyValue('display'), 'flex');
		assert.equal(el.style.length, 1);
	});

	test('preserves !important roundtrip and syncs to style attribute', () => {
		const { doc, body } = makeDoc();
		const el = doc.createElement('div');
		body.appendChild(el);

		el.style.setProperty('padding', '8px', 'important');
		assert.equal(el.style.getPropertyPriority('padding'), 'important');
		assert.match(el.style.cssText, /padding:\s*8px\s*!important/i);
		assert.match(
			el.getAttribute('style') ?? '',
			/padding:\s*8px\s*!important/i,
		);

		el.style.setProperty('padding', '12px', '');
		assert.equal(el.style.getPropertyValue('padding'), '12px');
		assert.equal(el.style.getPropertyPriority('padding'), '');
		assert.doesNotMatch(el.style.cssText, /!important/i);

		el.style.cssText = '';
		assert.equal(el.style.length, 0);
	});
});
