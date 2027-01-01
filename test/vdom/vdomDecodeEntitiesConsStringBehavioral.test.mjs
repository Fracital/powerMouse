import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('decodeEntities uses ConsString concat with exact HTML5 entity decoding', async () => {
	const src = readFileSync('src/vdom/VirtualDOM.ts', 'utf8');
	const fnMatch = src.match(
		/function decodeEntities\(text: string, isAttr = false\): string \{[\s\S]*?(?=\nfunction escapeText\()/,
	);
	assert.ok(fnMatch, 'expected decodeEntities function');
	assert.equal(fnMatch[0].includes('out.push('), false);
	assert.equal(fnMatch[0].includes('out.join('), false);

	const { parseHTMLDocument } = await loadVirtualDOM();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body>' +
			'<p id="t1">plain no entities</p>' +
			'<p id="t2">&amp; &lt;tag&gt; &quot;q&quot; &#65; &#x42; &#X43;</p>' +
			'<p id="t3">unknown &notanentity; & and trailing &amp;</p>' +
			'<a id="a1" href="/search?a=1&copy=2&amp;b=3">link</a>' +
			'</body></html>',
		'https://example.test/',
	);

	assert.equal(doc.getElementById('t1').textContent, 'plain no entities');
	assert.equal(doc.getElementById('t2').textContent, '& <tag> "q" A B C');
	assert.equal(
		doc.getElementById('t3').textContent,
		'unknown &notanentity; & and trailing &',
	);
	// HTML5 forbids decoding semicolon-less legacy entity '&copy' before '=' in attributes.
	assert.equal(
		doc.getElementById('a1').getAttribute('href'),
		'/search?a=1&copy=2&b=3',
	);
});
