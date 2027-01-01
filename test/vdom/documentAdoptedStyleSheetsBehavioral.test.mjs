import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('VirtualDocument.adoptedStyleSheets copies arrays and converts iterables', () => {
	const doc = new VirtualDocument();
	const s1 = { cssRules: [] };
	const s2 = { cssRules: [] };

	const arr = [s1];
	doc.adoptedStyleSheets = arr;
	arr.push(s2);
	assert.equal(Array.isArray(doc.adoptedStyleSheets), true);
	assert.equal(doc.adoptedStyleSheets.length, 1);
	assert.equal(doc.adoptedStyleSheets[0], s1);

	const set = new Set([s1, s2]);
	doc.adoptedStyleSheets = set;
	assert.equal(Array.isArray(doc.adoptedStyleSheets), true);
	assert.equal(doc.adoptedStyleSheets.length, 2);
	assert.equal(doc.adoptedStyleSheets[0], s1);
	assert.equal(doc.adoptedStyleSheets[1], s2);

	const ref = doc.adoptedStyleSheets;
	doc.adoptedStyleSheets = [s2];
	assert.equal(doc.adoptedStyleSheets, ref);
	assert.deepEqual(doc.adoptedStyleSheets, [s2]);
});
