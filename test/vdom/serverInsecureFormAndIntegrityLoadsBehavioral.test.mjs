import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { formFields, insecureFormPage } from './src/server/insecureForm.ts';
				export { importMapIntegrity, registerIntegrityLoads } from './src/server/integrityLoads.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('formFields and insecureFormPage handle GET, urlencoded, files, and HTML escaping', async () => {
	const { formFields, insecureFormPage } = await loadModules();

	assert.deepEqual(
		await formFields(new Request('https://ex.com/submit', { method: 'GET' })),
		[],
	);

	const urlEncoded = new Request('https://ex.com/submit', {
		method: 'POST',
		headers: {
			'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
		},
		body: 'user=alice&note=a%26b',
	});
	assert.deepEqual(await formFields(urlEncoded), [
		['user', 'alice'],
		['note', 'a&b'],
	]);

	// Non-form content-type returns null (no "Send anyway" button)
	assert.equal(
		await formFields(
			new Request('https://ex.com/submit', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}',
			}),
		),
		null,
	);

	// Multipart form with file returns null
	const fd = new FormData();
	fd.append('file', new File(['abc'], 'a.txt', { type: 'text/plain' }));
	assert.equal(
		await formFields(
			new Request('https://ex.com/upload', { method: 'POST', body: fd }),
		),
		null,
	);

	const res = insecureFormPage(
		'https://proxy.ex/doc?a=1&b=2',
		'POST',
		[['k"<>&\'', 'v"<>&\'']],
		'application/x-www-form-urlencoded',
	);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('cache-control'), 'no-store');
	const html = await res.text();
	assert.match(html, /id="proceed-button"/);
	assert.match(html, /action="https:\/\/proxy\.ex\/doc\?a=1&amp;b=2"/);
	assert.match(html, /name="k&quot;&lt;&gt;&amp;&#39;"/);
	assert.match(html, /value="v&quot;&lt;&gt;&amp;&#39;"/);

	const noSendHtml = await insecureFormPage(
		'https://proxy.ex/doc',
		'POST',
		null,
		'multipart/form-data',
	).text();
	assert.equal(noSendHtml.includes('id="proceed-button"'), false);
});

test('registerIntegrityLoads merges import map integrities per client and strips fragments', async () => {
	const { importMapIntegrity, registerIntegrityLoads } = await loadModules();
	const router = { routes: new Map() };
	registerIntegrityLoads(router);
	const handler = [...router.routes.values()][0];

	const post = (entries, clientId) =>
		handler(
			new Request('https://proxy.ex/sri/importmap', {
				method: 'POST',
				body: JSON.stringify([entries]),
			}),
			'/sri/importmap',
			clientId ? { clientId } : undefined,
		);

	// Missing clientId returns false without storing
	assert.equal(
		await (await post([['https://ex.com/a.js', 'sha256-1']], undefined)).json(),
		false,
	);
	assert.equal(importMapIntegrity('c1', 'https://ex.com/a.js'), null);

	// First map records entry (fragment stripped); later map cannot overwrite it
	assert.equal(
		await (
			await post(
				[
					['https://ex.com/a.js#frag1', 'sha256-first'],
					['', 'sha256-empty'],
					['bad', 123],
				],
				'c1',
			)
		).json(),
		true,
	);
	assert.equal(
		await (
			await post(
				[
					['https://ex.com/a.js#frag2', 'sha256-second'],
					['https://ex.com/b.js', 'sha256-b'],
				],
				'c1',
			)
		).json(),
		true,
	);

	assert.equal(
		importMapIntegrity('c1', 'https://ex.com/a.js#other'),
		'sha256-first',
	);
	assert.equal(importMapIntegrity('c1', 'https://ex.com/b.js'), 'sha256-b');
	// Client isolation
	assert.equal(importMapIntegrity('c2', 'https://ex.com/a.js'), null);
});
