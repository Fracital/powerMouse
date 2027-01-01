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

describe('src/vdom/VirtualDOM.ts dataset, classList, attributes, and style sync', () => {
	test('dataset camelCase syncs bidirectionally with data-kebab-case attributes', () => {
		const { doc, body } = makeDoc();
		const el = doc.createElement('div');
		body.appendChild(el);

		el.dataset.userId = '42';
		assert.equal(el.getAttribute('data-user-id'), '42');

		el.setAttribute('data-item-count', '7');
		assert.equal(el.dataset.itemCount, '7');

		delete el.dataset.userId;
		assert.equal(el.getAttribute('data-user-id'), null);
		assert.equal(el.dataset.userId, undefined);

		el.removeAttribute('data-item-count');
		assert.equal(el.dataset.itemCount, undefined);
	});

	test('classList.toggle respects force flag and syncs with class attribute', () => {
		const { doc, body } = makeDoc();
		const el = doc.createElement('div');
		body.appendChild(el);

		assert.equal(el.classList.toggle('active'), true);
		assert.equal(el.classList.contains('active'), true);
		assert.equal(el.getAttribute('class'), 'active');

		assert.equal(el.classList.toggle('active', true), true);
		assert.equal(el.getAttribute('class'), 'active');

		assert.equal(el.classList.toggle('active', false), false);
		assert.equal(el.classList.contains('active'), false);
		assert.equal(el.getAttribute('class'), null);

		el.setAttribute('class', 'a b');
		assert.equal(el.classList.contains('a'), true);
		assert.equal(el.classList.contains('b'), true);
		assert.equal(el.classList.length, 2);

		el.removeAttribute('class');
		assert.equal(el.classList.length, 0);
	});

	test('style.setProperty tracks value, priority, and reflects in style attribute', () => {
		const { doc, body } = makeDoc();
		const el = doc.createElement('div');
		body.appendChild(el);

		el.style.setProperty('color', 'red', 'important');
		assert.equal(el.style.getPropertyValue('color'), 'red');
		assert.equal(el.style.getPropertyPriority('color'), 'important');
		assert.match(el.getAttribute('style') ?? '', /color:\s*red\s*!important/i);

		el.style.setProperty('color', 'blue');
		assert.equal(el.style.getPropertyValue('color'), 'blue');
		assert.equal(el.style.getPropertyPriority('color'), '');

		el.style.setProperty('color', 'green', '');
		assert.equal(el.style.getPropertyValue('color'), 'green');
		assert.equal(el.style.getPropertyPriority('color'), '');

		el.style.removeProperty('color');
		assert.equal(el.style.getPropertyValue('color'), '');
	});
});
