import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseHTMLDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('DOMTokenList.contains direct attrs fast path preserves exact equality, whitespace, boundary, and coercion semantics', async () => {
	const { parseHTMLDocument } = await loadVdom();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body>' +
			'<div id="empty"></div>' +
			'<div id="sole" class="card"></div>' +
			'<div id="multi" class="card featured btn"></div>' +
			'<div id="ws" class="a b"></div>' +
			'</body></html>',
		'https://example.com/',
	);

	assert.equal(doc.getElementById('empty').classList.contains('card'), false);
	assert.equal(doc.getElementById('sole').classList.contains('card'), true);
	assert.equal(doc.getElementById('sole').classList.contains('car'), false);
	assert.equal(doc.getElementById('sole').classList.contains(''), false);
	assert.equal(
		doc.getElementById('sole').classList.contains({ toString: () => 'card' }),
		true,
	);
	assert.equal(
		doc.getElementById('multi').classList.contains('featured'),
		true,
	);
	assert.equal(doc.getElementById('multi').classList.contains('feat'), false);
	assert.equal(doc.getElementById('ws').classList.contains('a b'), false);
	assert.equal(doc.getElementById('ws').classList.contains('a'), true);
	assert.equal(doc.getElementById('ws').classList.contains('b'), true);
});
