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

test('createElement fast path preserves exact HTML namespace, casing, custom elements, and error behavior', async () => {
	const { parseHTMLDocument } = await loadVdom();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body></body></html>',
		'https://example.com/',
	);

	// Simple ASCII tags, uppercase tags, and custom elements.
	const div = doc.createElement('div');
	assert.equal(div.localName, 'div');
	assert.equal(div.tagName, 'DIV');
	assert.equal(div.namespaceURI, 'http://www.w3.org/1999/xhtml');

	const upper = doc.createElement('SPAN');
	assert.equal(upper.localName, 'span');
	assert.equal(upper.tagName, 'SPAN');
	assert.equal(upper.namespaceURI, 'http://www.w3.org/1999/xhtml');

	const custom = doc.createElement('my-widget-2');
	assert.equal(custom.localName, 'my-widget-2');
	assert.equal(custom.namespaceURI, 'http://www.w3.org/1999/xhtml');

	// Non-string coercion still works.
	const coerced = doc.createElement({ toString: () => 'section' });
	assert.equal(coerced.localName, 'section');

	// Edge cases still go through full XML/QName validation.
	assert.throws(() => doc.createElement(''), { name: 'InvalidCharacterError' });
	assert.throws(() => doc.createElement('1bad'), {
		name: 'InvalidCharacterError',
	});
	assert.throws(() => doc.createElement('a b'), {
		name: 'InvalidCharacterError',
	});
	assert.throws(() => doc.createElement('xmlns'), { name: 'NamespaceError' });
	assert.throws(() => doc.createElement('xml:lang'), {
		name: 'NamespaceError',
	});
	const qnameEl = doc.createElement('a:b');
	assert.equal(qnameEl.localName, 'b');
	assert.equal(qnameEl.tagName, 'A:B');
});
