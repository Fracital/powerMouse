import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as ho from './src/server/httpsOnly.ts';
				export * as iform from './src/server/insecureForm.ts';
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
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('httpsOnly tracks upgrades with hash strip, issues single-use offer tokens, and escapes HTML/script', async () => {
	const { ho } = await loadModules();

	assert.equal(ho.httpsOnlyUpgradeOf('https://proxy.test/r/1'), null);
	ho.rememberHttpsOnlyUpgrade(
		'https://proxy.test/r/1#top',
		'http://plain.test/page',
	);
	assert.equal(
		ho.httpsOnlyUpgradeOf('https://proxy.test/r/1#other'),
		'http://plain.test/page',
	);

	const resp = ho.httpsOnlyPage(
		'http://plain.test/a?x=<script>&y=1',
		'https://proxy.test/r/http',
		'https://proxy.test/s/https-only',
		'client-1',
	);
	assert.equal(resp.status, 200);
	assert.equal(resp.headers.get('cache-control'), 'no-store');
	const html = await resp.text();
	assert.match(html, /<strong>plain\.test<\/strong>/);
	assert.doesNotMatch(html, /a\?x=<script>/);
	assert.match(html, /\\u003cscript\\u003e/);

	const tokenMatch = html.match(/body: "([0-9a-f]{32})"/);
	assert.ok(tokenMatch, 'expected 32-hex offer token in interstitial script');
	assert.equal(ho.takeHttpsOnlyOffer(tokenMatch[1]), 'plain.test');
	// Token is single-use.
	assert.equal(ho.takeHttpsOnlyOffer(tokenMatch[1]), null);

	// Invalid source URL yields no offer token.
	const badResp = ho.httpsOnlyPage(
		'not a url',
		'https://proxy.test/r/bad',
		'https://proxy.test/s/https-only',
	);
	const badHtml = await badResp.text();
	assert.match(badHtml, /body: ""/);
});

test('insecureForm extracts replayable form fields and escapes interstitial attributes', async () => {
	const { iform } = await loadModules();

	assert.deepEqual(
		await iform.formFields(new Request('http://a.test/f', { method: 'GET' })),
		[],
	);
	assert.equal(
		await iform.formFields(
			new Request('http://a.test/f', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{"a":1}',
			}),
		),
		null,
	);
	assert.deepEqual(
		await iform.formFields(
			new Request('http://a.test/f', {
				method: 'POST',
				headers: {
					'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
				},
				body: 'user=alice&note=hello+world',
			}),
		),
		[
			['user', 'alice'],
			['note', 'hello world'],
		],
	);

	// File upload in multipart/form-data returns null.
	const fd = new FormData();
	fd.append('file', new Blob(['x']), 'a.txt');
	assert.equal(
		await iform.formFields(
			new Request('http://a.test/upload', { method: 'POST', body: fd }),
		),
		null,
	);

	// Escapes action, enctype, field names, and field values.
	const page = iform.insecureFormPage(
		'https://proxy.test/a"><script>',
		'POST',
		[['k"<', "v&>'"]],
		'application/x-www-form-urlencoded"',
	);
	const html = await page.text();
	assert.match(
		html,
		/action="https:\/\/proxy\.test\/a&quot;&gt;&lt;script&gt;"/,
	);
	assert.match(html, /name="k&quot;&lt;" value="v&amp;&gt;&#39;"/);
	assert.match(html, /Send anyway/);

	// null fields omits the send form entirely.
	const noSend = await iform
		.insecureFormPage('https://proxy.test/x', 'POST', null, 'text/plain')
		.text();
	assert.doesNotMatch(noSend, /Send anyway/);
});
