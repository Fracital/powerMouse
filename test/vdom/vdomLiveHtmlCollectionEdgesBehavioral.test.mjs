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

describe('src/vdom/VirtualDOM.ts live HTMLCollection edge cases', () => {
	test('empty collection, out-of-bounds item, namedItem id/name priority, and iteration', () => {
		const { doc, body } = makeDoc();
		const live = body.getElementsByTagName('input');

		assert.equal(live.length, 0);
		assert.equal(live.item(0), null);
		assert.equal(live.item(-1), null);
		assert.equal(live.namedItem('missing'), null);
		assert.deepEqual([...live], []);

		const byName = doc.createElement('input');
		byName.setAttribute('name', 'target');
		body.appendChild(byName);

		assert.equal(live.length, 1);
		assert.equal(live.namedItem('target'), byName);

		const byId = doc.createElement('input');
		byId.id = 'target';
		body.appendChild(byId);

		assert.equal(live.length, 2);
		assert.equal(live.namedItem('target'), byId);
		assert.equal(live.item(0), byName);
		assert.equal(live.item(1), byId);
		assert.equal(live.item(2), null);

		const collected = [];
		for (const el of live) collected.push(el);
		assert.deepEqual(collected, [byName, byId]);
		assert.deepEqual([...live], [byName, byId]);
	});

	test('nested dynamic insert/remove and case-insensitive HTML tag matching', () => {
		const { doc, body } = makeDoc();
		const container = doc.createElement('section');
		body.appendChild(container);

		const docDivs = doc.getElementsByTagName('DIV');
		const bodyDivs = body.getElementsByTagName('div');
		const multiClass = container.getElementsByClassName('alpha beta');

		assert.equal(docDivs.length, 0);
		assert.equal(bodyDivs.length, 0);
		assert.equal(multiClass.length, 0);

		const nested = doc.createElement('div');
		nested.setAttribute('class', 'alpha beta');
		container.appendChild(nested);

		assert.equal(docDivs.length, 1);
		assert.equal(bodyDivs.length, 1);
		assert.equal(multiClass.length, 1);

		const deep = doc.createElement('div');
		deep.setAttribute('class', 'beta alpha gamma');
		nested.appendChild(deep);

		assert.equal(docDivs.length, 2);
		assert.equal(bodyDivs.length, 2);
		assert.equal(multiClass.length, 2);
		assert.deepEqual([...multiClass], [nested, deep]);

		body.removeChild(container);
		assert.equal(docDivs.length, 0);
		assert.equal(bodyDivs.length, 0);
		assert.equal(multiClass.length, 2);
	});
});
