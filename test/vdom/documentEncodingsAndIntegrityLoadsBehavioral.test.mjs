import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPath, stubs = {}) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(entryPath)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /.*/ }, (args) => {
						if (Object.hasOwn(stubs, args.path)) {
							return { path: args.path, namespace: 'stub' };
						}
						return null;
					});
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs[args.path],
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('documentEncodings ignores utf-8/utf-16, replaces entries, and evicts oldest past 512', async () => {
	const { rememberDocumentEncoding, documentEncodingOf } = await loadModule(
		'src/server/documentEncodings.ts',
	);

	assert.equal(documentEncodingOf(undefined), 'utf-8');
	assert.equal(documentEncodingOf('missing'), 'utf-8');

	rememberDocumentEncoding(undefined, 'shift_jis');
	rememberDocumentEncoding('c1', 'shift_jis');
	assert.equal(documentEncodingOf('c1'), 'shift_jis');

	// Setting utf-8 or utf-16 clears any previous legacy encoding.
	rememberDocumentEncoding('c1', 'utf-8');
	assert.equal(documentEncodingOf('c1'), 'utf-8');
	rememberDocumentEncoding('c1', 'euc-jp');
	rememberDocumentEncoding('c1', 'utf-16le');
	assert.equal(documentEncodingOf('c1'), 'utf-8');

	// LRU cap at 512 entries.
	for (let i = 0; i < 512; i++) {
		rememberDocumentEncoding(`lru-${i}`, 'windows-1252');
	}
	assert.equal(documentEncodingOf('lru-0'), 'windows-1252');
	rememberDocumentEncoding('lru-0', 'iso-8859-2');
	rememberDocumentEncoding('lru-512', 'big5');
	assert.equal(documentEncodingOf('lru-1'), 'utf-8');
	assert.equal(documentEncodingOf('lru-0'), 'iso-8859-2');
	assert.equal(documentEncodingOf('lru-512'), 'big5');
});

test('integrityLoads validates JSON, strips fragments, keeps first integrity per URL, and handles eviction', async () => {
	const { importMapIntegrity, registerIntegrityLoads } = await loadModule(
		'src/server/integrityLoads.ts',
		{
			'./Router': `
				export function json(status, body) {
					return new Response(JSON.stringify(body), {
						status,
						headers: { 'content-type': 'application/json' },
					});
				}
			`,
		},
	);

	const routes = new Map();
	registerIntegrityLoads({ routes });
	assert.equal(routes.size, 1);
	const handler = [...routes.values()][0];

	// Malformed JSON returns 400.
	const bad = await handler(
		new Request('https://p.example/sri/importmap', {
			method: 'POST',
			body: '{not-json',
		}),
		'/sri/importmap',
		{ clientId: 'doc-1' },
	);
	assert.equal(bad.status, 400);

	// Missing clientId or non-array body returns false.
	const noClient = await handler(
		new Request('https://p.example/sri/importmap', {
			method: 'POST',
			body: JSON.stringify([[['https://a.example/m.js', 'sha256-1']]]),
		}),
		'/sri/importmap',
		{},
	);
	assert.equal(await noClient.json(), false);

	// Valid entries ignore invalid items, strip #hash, and do not overwrite earlier entries.
	const ok1 = await handler(
		new Request('https://p.example/sri/importmap', {
			method: 'POST',
			body: JSON.stringify([
				[
					['https://a.example/m.js#frag1', 'sha256-first'],
					['', 'sha256-empty'],
					['https://a.example/bad.js', 123],
					'not-an-array',
				],
			]),
		}),
		'/sri/importmap',
		{ clientId: 'doc-1' },
	);
	assert.equal(await ok1.json(), true);
	assert.equal(
		importMapIntegrity('doc-1', 'https://a.example/m.js#other'),
		'sha256-first',
	);
	assert.equal(importMapIntegrity('doc-1', 'https://a.example/bad.js'), null);
	assert.equal(importMapIntegrity(undefined, 'https://a.example/m.js'), null);

	const ok2 = await handler(
		new Request('https://p.example/sri/importmap', {
			method: 'POST',
			body: JSON.stringify([[['https://a.example/m.js', 'sha256-second']]]),
		}),
		'/sri/importmap',
		{ clientId: 'doc-1' },
	);
	assert.equal(await ok2.json(), true);
	assert.equal(
		importMapIntegrity('doc-1', 'https://a.example/m.js'),
		'sha256-first',
	);
});
