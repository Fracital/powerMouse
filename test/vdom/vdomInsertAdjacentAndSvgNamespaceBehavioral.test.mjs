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

describe('src/vdom/VirtualDOM.ts insertAdjacentHTML, insertAdjacentElement, and SVG namespaces', () => {
	test('insertAdjacentHTML inserts at all four positions and rejects invalid position', () => {
		const { doc, body } = makeDoc();
		const target = doc.createElement('div');
		target.id = 'center';
		body.appendChild(target);

		target.insertAdjacentHTML('beforebegin', '<span id="bb"></span>');
		target.insertAdjacentHTML('afterbegin', '<em id="ab"></em>');
		target.insertAdjacentHTML('beforeend', '<strong id="be"></strong>');
		target.insertAdjacentHTML('afterend', '<b id="ae"></b>');

		assert.deepEqual(
			[...body.children].map((el) => el.id),
			['bb', 'center', 'ae'],
		);
		assert.deepEqual(
			[...target.children].map((el) => el.id),
			['ab', 'be'],
		);
		assert.throws(() => target.insertAdjacentHTML('nope', '<i/>'));
	});

	test('insertAdjacentElement moves elements cleanly and SVG innerHTML keeps namespace', () => {
		const { doc, body } = makeDoc();
		const target = doc.createElement('div');
		body.appendChild(target);

		const before = doc.createElement('p');
		before.id = 'p-before';
		const after = doc.createElement('p');
		after.id = 'p-after';
		target.insertAdjacentElement('beforebegin', before);
		target.insertAdjacentElement('afterend', after);

		assert.deepEqual(
			[...body.children].map((el) => el.id),
			['p-before', '', 'p-after'],
		);

		const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
		body.appendChild(svg);
		svg.innerHTML = '<g><circle cx="5" cy="5" r="3"/></g>';
		const g = svg.firstElementChild;
		assert.ok(g);
		const circle = g.firstElementChild;
		assert.ok(circle);
		assert.equal(circle.getAttribute('r'), '3');
		assert.equal(g.namespaceURI, 'http://www.w3.org/2000/svg');
		assert.equal(circle.namespaceURI, 'http://www.w3.org/2000/svg');
	});
});
