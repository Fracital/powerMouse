import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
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

const { VirtualDocument, createHtmlElementForTag } = mod;

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/SelectorEngine.ts :required, :optional, :link, :any-link behavioral', () => {
	test('matches :required and :optional on form controls only', () => {
		const { doc, body } = makeDoc();

		for (const tag of ['input', 'select', 'textarea']) {
			const el = doc.createElement(tag);
			body.appendChild(el);

			assert.equal(el.matches(':required'), false);
			assert.equal(el.matches(':optional'), true);

			el.setAttribute('required', '');
			assert.equal(el.matches(':required'), true);
			assert.equal(el.matches(':optional'), false);

			el.removeAttribute('required');
			assert.equal(el.matches(':required'), false);
			assert.equal(el.matches(':optional'), true);
		}

		const input = createHtmlElementForTag(doc, 'input');
		body.appendChild(input);
		input.required = true;
		assert.equal(input.matches(':required'), true);
		assert.equal(input.matches(':optional'), false);
		input.required = false;
		assert.equal(input.matches(':required'), false);
		assert.equal(input.matches(':optional'), true);

		const div = doc.createElement('div');
		body.appendChild(div);
		assert.equal(div.matches(':required'), false);
		assert.equal(div.matches(':optional'), false);
		div.setAttribute('required', '');
		assert.equal(div.matches(':required'), false);
		assert.equal(div.matches(':optional'), false);

		const button = doc.createElement('button');
		button.setAttribute('required', '');
		assert.equal(button.matches(':required'), false);
		assert.equal(button.matches(':optional'), false);
	});

	test('matches :link and :any-link on a and area with href', () => {
		const { doc, body } = makeDoc();

		for (const tag of ['a', 'area']) {
			const el = doc.createElement(tag);
			body.appendChild(el);

			assert.equal(el.matches(':link'), false);
			assert.equal(el.matches(':any-link'), false);

			el.setAttribute('href', 'https://example.com');
			assert.equal(el.matches(':link'), true);
			assert.equal(el.matches(':any-link'), true);

			el.removeAttribute('href');
			assert.equal(el.matches(':link'), false);
			assert.equal(el.matches(':any-link'), false);
		}

		const span = doc.createElement('span');
		span.setAttribute('href', 'https://example.com');
		body.appendChild(span);
		assert.equal(span.matches(':link'), false);
		assert.equal(span.matches(':any-link'), false);
	});
});
