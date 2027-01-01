import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { DOWNLOADED_TEXT, textDocumentKind, textDocumentBody } =
	await loadModule('src/server/extensions/textDocument.ts');
const { contextDeparture, contextArrived } = await loadModule(
	'src/server/siteContext.ts',
);

describe('src/server/extensions/textDocument', () => {
	test('classifies downloaded, json, script, and text MIME types accurately', () => {
		assert.equal(DOWNLOADED_TEXT.size, 23);
		for (const mime of DOWNLOADED_TEXT) {
			assert.equal(textDocumentKind(mime), null, `expected null for ${mime}`);
		}
		assert.equal(textDocumentKind('application/json'), 'json');
		assert.equal(textDocumentKind('application/problem+json'), 'json');
		assert.equal(textDocumentKind('text/json'), 'json');
		assert.equal(textDocumentKind('application/javascript'), 'text');
		assert.equal(textDocumentKind('text/plain'), 'text');
		assert.equal(textDocumentKind('text/html'), null);
		assert.equal(textDocumentKind('text/xml'), null);
		assert.equal(textDocumentKind('image/png'), null);
	});

	test('streams escaped HTML wrapper for text and json documents including NUL -> U+FFFD', async () => {
		const input = new Response('a & <b\0>').body;
		const stream = textDocumentBody(input, 'text/plain; charset=utf-8', 'text');
		const html = await new Response(stream).text();
		assert.ok(html.startsWith('<html><head>'));
		assert.ok(html.includes('a &amp; &lt;b\uFFFD&gt;'));
		assert.ok(html.endsWith('</pre></body></html>'));

		const jsonStream = textDocumentBody(
			new Response('{"x":"<y>"}').body,
			'application/json',
			'json',
		);
		const jsonHtml = await new Response(jsonStream).text();
		assert.ok(
			jsonHtml.includes('{&quot;x&quot;:&quot;&lt;y&gt;&quot;}') ||
				jsonHtml.includes('{"x":"&lt;y&gt;"}'),
		);
		assert.ok(jsonHtml.includes('json-formatter-container'));
	});
});

describe('src/server/siteContext', () => {
	test('round-trips upgradeInsecure across contextArrived and contextDeparture', async () => {
		const referrer = 'https://proxy.example/stomp/k1/html/https://a.example/';
		assert.equal(
			await contextDeparture(referrer, null, '/stomp/k1/'),
			undefined,
		);

		contextArrived({ upgradeInsecure: true }, referrer, '/stomp/k1/', false);
		const departed = await contextDeparture(referrer, null, '/stomp/k1/');
		assert.deepEqual(departed, { upgradeInsecure: true });

		contextArrived(undefined, referrer, '/stomp/k1/', false);
	});
});
