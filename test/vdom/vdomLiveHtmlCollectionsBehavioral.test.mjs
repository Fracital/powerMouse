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

describe('src/vdom/VirtualDOM.ts live getElementsByTagName and getElementsByClassName', () => {
	test('reflects appendChild, removeChild, and class mutations live on element and document', () => {
		const { doc, body } = makeDoc();
		const s1 = doc.createElement('span');
		s1.setAttribute('class', 'k');
		s1.id = 'first';
		body.appendChild(s1);

		const elTags = body.getElementsByTagName('span');
		const elClasses = body.getElementsByClassName('k');
		const docTags = doc.getElementsByTagName('span');
		const docClasses = doc.getElementsByClassName('k');

		assert.equal(elTags.length, 1);
		assert.equal(elClasses.length, 1);
		assert.equal(docTags.length, 1);
		assert.equal(docClasses.length, 1);
		assert.equal(elTags[0], s1);
		assert.equal(elTags.item(0), s1);
		assert.equal(elTags.namedItem('first'), s1);
		assert.equal(elTags.item(1), null);

		const s2 = doc.createElement('span');
		s2.setAttribute('class', 'k');
		body.appendChild(s2);

		assert.equal(elTags.length, 2);
		assert.equal(elClasses.length, 2);
		assert.equal(docTags.length, 2);
		assert.equal(docClasses.length, 2);
		assert.equal(elTags[1], s2);
		assert.deepEqual(Array.from(elTags), [s1, s2]);

		s2.classList.remove('k');
		assert.equal(elTags.length, 2);
		assert.equal(elClasses.length, 1);
		assert.equal(docClasses.length, 1);

		s2.classList.add('k');
		assert.equal(elClasses.length, 2);
		assert.equal(docClasses.length, 2);

		body.removeChild(s1);
		assert.equal(elTags.length, 1);
		assert.equal(elClasses.length, 1);
		assert.equal(docTags.length, 1);
		assert.equal(docClasses.length, 1);
		assert.equal(elTags[0], s2);
	});
});
