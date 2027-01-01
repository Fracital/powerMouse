import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHeaders() {
	const entry = path.resolve('src/headers.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('capitalizeHeader, capitalizeHeaders, and isStandardHeader handle known and custom headers', async () => {
	const { capitalizeHeader, capitalizeHeaders, isStandardHeader } =
		await loadHeaders();

	assert.equal(capitalizeHeader('content-type'), 'Content-Type');
	assert.equal(capitalizeHeader('etag'), 'ETag');
	assert.equal(capitalizeHeader('x-custom'), 'x-custom');
	assert.equal(isStandardHeader('Content-Type'), true);
	assert.equal(isStandardHeader('SEC-FETCH-SITE'), true);
	assert.equal(isStandardHeader('x-custom'), false);

	const out = capitalizeHeaders(
		new Headers({ 'content-type': 'text/html', 'x-custom': '1' }),
	);
	assert.deepEqual(out, [
		['Content-Type', 'text/html'],
		['x-custom', '1'],
	]);
});

test('rewriteLinkHeader strips integrity only on rewritten routes and leaves bad/throwing entries intact', async () => {
	const { rewriteLinkHeader } = await loadHeaders();

	const header =
		'<https://cdn.test/a.css>; rel="Preload"; as=style; integrity="sha256-AbC=", ' +
		'<https://cdn.test/b.woff2>; rel=preload; as=font; integrity="sha256-XyZ=", ' +
		'not-a-link, <https://cdn.test/fail.js>; rel=preload; as=script';
	const seen = [];
	const result = rewriteLinkHeader(header, (target, params, raw) => {
		seen.push({ target, params, raw });
		if (target.endsWith('fail.js')) throw new Error('unroutable');
		if (target.endsWith('.css')) {
			return { href: '/stomp/css/a.css', rewritten: true };
		}
		return { href: '/stomp/bin/b.woff2', rewritten: false };
	});

	assert.equal(seen[0].params.rel, 'preload');
	assert.equal(seen[0].raw.integrity, 'sha256-AbC=');
	assert.equal(seen[0].params.integrity, 'sha256-abc=');

	assert.ok(result.includes('</stomp/css/a.css>; rel="Preload"; as=style'));
	assert.ok(!result.includes('sha256-AbC='));
	assert.ok(
		result.includes(
			'</stomp/bin/b.woff2>; rel=preload; as=font; integrity="sha256-XyZ="',
		),
	);
	assert.ok(result.includes('not-a-link'));
	assert.ok(
		result.includes('<https://cdn.test/fail.js>; rel=preload; as=script'),
	);
});
