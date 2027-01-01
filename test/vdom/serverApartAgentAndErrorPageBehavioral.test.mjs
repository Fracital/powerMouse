import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as aa from './src/server/apartAgent.ts';
				export * as ep from './src/server/errorPage.ts';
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

test('apartAgent validates tokens, checks origin, escapes script attr, serves once, and tracks clients', async () => {
	const { aa } = await loadModules();
	const prevLoc = globalThis.location;
	globalThis.location = { origin: 'https://proxy.test' };
	try {
		const tok = 'AbCdEfGhIjKlMnOpQrSt';
		// Bad token length/chars and foreign origin are ignored.
		aa.allowApartAgent('short', 'https://proxy.test/a.js');
		aa.allowApartAgent('bad!token!12345678', 'https://proxy.test/a.js');
		aa.allowApartAgent(tok, 'https://evil.test/a.js');
		assert.equal(aa.apartAgentResponse(tok), null);

		aa.allowApartAgent(tok, 'https://proxy.test/a.js?x=1&y=<z>"');
		const resp = aa.apartAgentResponse(tok);
		assert.ok(resp);
		assert.equal(
			resp.headers.get('document-isolation-policy'),
			'isolate-and-credentialless',
		);
		const body = await resp.text();
		assert.match(
			body,
			/src="https:\/\/proxy\.test\/a\.js\?x=1&#38;y=&#60;z&#62;&#34;"/,
		);
		// Token is single-use.
		assert.equal(aa.apartAgentResponse(tok), null);
	} finally {
		globalThis.location = prevLoc;
	}

	assert.equal(aa.anyApartClient(), false);
	aa.rememberApartClient(undefined);
	assert.equal(aa.anyApartClient(), false);
	aa.rememberApartClient('c1');
	assert.equal(aa.anyApartClient(), true);
	assert.equal(aa.apartClient('c1'), true);
	assert.equal(aa.apartClient('c2'), false);
});

test('errorPage classifies destinations, escapes report scripts, and injects hostErrorPage safely', async () => {
	const { ep } = await loadModules();

	assert.equal(ep.isDocumentDestination('document'), true);
	assert.equal(ep.isDocumentDestination('iframe'), true);
	assert.equal(ep.isDocumentDestination('frame'), true);
	assert.equal(ep.isDocumentDestination('script'), false);

	const script = ep.errorReportScript(
		'https://site.test/</script>&\u2028\u2029',
		'cli-1',
	);
	assert.doesNotMatch(script, /<\/script>&/);
	assert.match(script, /\\u003c\/script\\u003e\\u0026\\u2028\\u2029/);

	const prevLoc = globalThis.location;
	const prevFetch = globalThis.fetch;
	globalThis.location = { origin: 'https://proxy.test' };
	globalThis.fetch = async (url) => {
		if (url === 'https://proxy.test/err.html') {
			return new Response(
				'<html><head><title>Err</title></head><body>ok</body></html>',
				{
					status: 200,
				},
			);
		}
		return new Response('missing', { status: 404 });
	};
	try {
		const info = {
			url: 'https://site.test/x',
			status: 502,
			error: 'boom',
			kind: 'network',
		};
		assert.equal(await ep.hostErrorPage({ errorPage: undefined }, info), null);
		assert.equal(
			await ep.hostErrorPage({ errorPage: 'https://evil.test/err.html' }, info),
			null,
		);
		assert.equal(
			await ep.hostErrorPage({ errorPage: '/missing.html' }, info),
			null,
		);

		const res = await ep.hostErrorPage(
			{ errorPage: '/err.html', names: { error: 'customErr' } },
			info,
			{ client: 'cli-2' },
		);
		assert.ok(res);
		assert.equal(res.status, 502);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		const html = await res.text();
		assert.match(html, /globalThis\["customErr"\] =/);
		assert.match(html, /cli-2/);
	} finally {
		globalThis.location = prevLoc;
		globalThis.fetch = prevFetch;
	}
});
