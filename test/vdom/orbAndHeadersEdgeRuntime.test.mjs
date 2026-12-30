import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('orbByHeaders and orbMedia handle uppercase types, short buffers, and media signatures', async () => {
	const { orbByHeaders, orbMedia } = await loadModule('src/server/orb.ts');
	const makeHeaders = (entries) => new Headers(entries);

	assert.equal(
		orbByHeaders(
			makeHeaders([
				['content-type', 'TEXT/HTML; charset=UTF-8'],
				['x-content-type-options', 'nosniff'],
			]),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(
			makeHeaders([['content-type', 'TEXT/HTML; charset=UTF-8']]),
			200,
		),
		'sniff',
	);
	assert.equal(
		orbByHeaders(makeHeaders([['content-type', 'application/json']]), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(makeHeaders([['content-type', 'text/javascript']]), 200),
		'allow',
	);
	assert.equal(orbMedia(new Uint8Array(0)), false);
	assert.equal(
		orbMedia(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])),
		true,
	);
	assert.equal(
		orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
		true,
	);
});

test('capitalizeHeaders and rewriteLinkHeader handle mixed casing and throwing routes', async () => {
	const { capitalizeHeaders, rewriteLinkHeader } =
		await loadModule('src/headers.ts');
	const raw = capitalizeHeaders(
		new Headers([
			['content-type', 'text/plain'],
			['x-custom-test', '1'],
		]),
	);
	const map = new Map(raw);
	assert.equal(map.get('Content-Type'), 'text/plain');
	assert.equal(map.get('x-custom-test'), '1');

	const rewritten = rewriteLinkHeader(
		'<https://good.test/a.js>; rel=preload; as=script; integrity="sha256-abc", <http://[bad>; rel=preload',
		(target, params) => {
			if (target.includes('[bad')) throw new TypeError('bad URL');
			return { href: `/routed/${params.as}`, rewritten: true };
		},
	);
	assert.match(rewritten, /<\/routed\/script>; rel=preload; as=script,/);
	assert.equal(rewritten.includes('integrity='), false);
	assert.match(rewritten, /<http:\/\/\[bad>; rel=preload$/);
});
