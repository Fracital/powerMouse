import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('insecureForm: extracts non-file form fields and escapes HTML in interstitial', async () => {
	const { formFields, insecureFormPage } = await loadBundle(
		`export * from './src/server/insecureForm.ts';`,
	);

	// GET/HEAD return empty field list without reading body
	assert.deepEqual(
		await formFields(new Request('http://insecure.example/f?a=1')),
		[],
	);
	assert.deepEqual(
		await formFields(
			new Request('http://insecure.example/f', { method: 'HEAD' }),
		),
		[],
	);

	// urlencoded POST returns field pairs
	const post = new Request('http://insecure.example/f', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: 'user=alice&note=%3Cb%3Ehi%3C%2Fb%3E',
	});
	assert.deepEqual(await formFields(post), [
		['user', 'alice'],
		['note', '<b>hi</b>'],
	]);

	// unsupported content-type returns null
	const jsonPost = new Request('http://insecure.example/f', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: '{}',
	});
	assert.equal(await formFields(jsonPost), null);

	// interstitial escapes hidden field values and omits form when fields is null
	const res = insecureFormPage(
		'/stomp/k/html/http://insecure.example/f',
		'post',
		[['q', 'a"b<c>d&e']],
		'application/x-www-form-urlencoded',
	);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('cache-control'), 'no-store');
	const html = await res.text();
	assert.match(html, /value="a&quot;b&lt;c&gt;d&amp;e"/);
	assert.match(html, /id="proceed-button"/);

	const noSend = await insecureFormPage(
		'/stomp/k/html/http://insecure.example/f',
		'post',
		null,
		'application/octet-stream',
	).text();
	assert.equal(noSend.includes('id="proceed-button"'), false);
});

test('errorPage: destination check and errorReportScript escaping', async () => {
	const { isDocumentDestination, errorReportScript } = await loadBundle(
		`export * from './src/server/errorPage.ts';`,
	);

	assert.equal(isDocumentDestination('document'), true);
	assert.equal(isDocumentDestination('iframe'), true);
	assert.equal(isDocumentDestination('frame'), true);
	assert.equal(isDocumentDestination('script'), false);
	assert.equal(isDocumentDestination(''), false);

	const script = errorReportScript('https://evil.example/</script><x>', 'c1');
	assert.match(script, /^<script>/);
	assert.match(script, /<\/script>$/);
	assert.equal(script.includes('</script><x>'), false);
	assert.match(script, /\\u003c\/script\\u003e/);
	assert.match(script, /"c1"/);
});
