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
	return { doc, html, body };
}

describe('src/vdom/SelectorEngine.ts :focus, :focus-within, :root, and :only-of-type', () => {
	test(':focus and :focus-within track focus transitions including Shadow DOM host', () => {
		const { doc, body } = makeDoc();
		const host = doc.createElement('div');
		const shadow = host.attachShadow({ mode: 'open' });
		const input = doc.createElement('input');
		shadow.appendChild(input);
		body.appendChild(host);

		assert.equal(input.matches(':focus'), false);
		assert.equal(host.matches(':focus-within'), false);

		input.focus();
		assert.equal(input.matches(':focus'), true);
		assert.equal(input.matches(':focus-within'), true);
		assert.equal(host.matches(':focus-within'), true);
		assert.equal(body.matches(':focus-within'), true);

		input.blur();
		assert.equal(input.matches(':focus'), false);
		assert.equal(host.matches(':focus-within'), false);
	});

	test(':root, :first-of-type, :last-of-type, and :only-of-type match accurately', () => {
		const { doc, html, body } = makeDoc();
		assert.equal(html.matches(':root'), true);
		assert.equal(body.matches(':root'), false);

		const wrap = doc.createElement('div');
		const p1 = doc.createElement('p');
		const span = doc.createElement('span');
		const p2 = doc.createElement('p');
		wrap.appendChild(p1);
		wrap.appendChild(span);
		wrap.appendChild(p2);
		body.appendChild(wrap);

		assert.equal(span.matches(':only-of-type'), true);
		assert.equal(span.matches(':first-of-type'), true);
		assert.equal(span.matches(':last-of-type'), true);
		assert.equal(span.matches(':only-child'), false);

		assert.equal(p1.matches(':first-of-type'), true);
		assert.equal(p1.matches(':last-of-type'), false);
		assert.equal(p1.matches(':only-of-type'), false);

		assert.equal(p2.matches(':first-of-type'), false);
		assert.equal(p2.matches(':last-of-type'), true);
	});
});
