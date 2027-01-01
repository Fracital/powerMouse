import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export {
			rememberDocumentEncoding,
			documentEncodingOf,
		} from './src/server/documentEncodings.ts';
		export {
			importMapIntegrity,
			registerIntegrityLoads,
		} from './src/server/integrityLoads.ts';
	`;
	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-docenc-sri.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-router',
				setup(build) {
					build.onResolve({ filter: /^\.\/Router$/ }, () => ({
						path: '__stub_router__',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export function json(status, body) {
								return new Response(JSON.stringify(body), {
									status,
									headers: { 'content-type': 'application/json' },
								});
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('documentEncodings: ignores utf-8/utf-16, clears replaced client, evicts at 512', async () => {
	const { rememberDocumentEncoding, documentEncodingOf } = await loadModules();

	assert.equal(documentEncodingOf(undefined), 'utf-8');
	assert.equal(documentEncodingOf('missing'), 'utf-8');

	rememberDocumentEncoding(undefined, 'shift_jis');
	rememberDocumentEncoding('c1', 'shift_jis');
	assert.equal(documentEncodingOf('c1'), 'shift_jis');

	// Updating c1 to utf-8 or utf-16 removes its legacy encoding
	rememberDocumentEncoding('c1', 'utf-8');
	assert.equal(documentEncodingOf('c1'), 'utf-8');
	rememberDocumentEncoding('c1', 'windows-1252');
	rememberDocumentEncoding('c1', 'utf-16le');
	assert.equal(documentEncodingOf('c1'), 'utf-8');

	// KEPT = 512 FIFO eviction
	for (let i = 0; i < 513; i++) {
		rememberDocumentEncoding(`ev-${i}`, 'iso-8859-2');
	}
	assert.equal(documentEncodingOf('ev-0'), 'utf-8');
	assert.equal(documentEncodingOf('ev-1'), 'iso-8859-2');
	assert.equal(documentEncodingOf('ev-512'), 'iso-8859-2');
});

test('integrityLoads: /sri/importmap validation, first-wins merge, hash stripping, and 256-client cap', async () => {
	const { importMapIntegrity, registerIntegrityLoads } = await loadModules();

	const router = { routes: new Map() };
	registerIntegrityLoads(router);
	const [re, handler] = [...router.routes.entries()][0];
	assert.equal(re.test('/sri/importmap'), true);
	assert.equal(re.test('/sri/other'), false);

	const post = (body, clientId) =>
		handler(
			new Request('https://host/sri/importmap', {
				method: 'POST',
				body: typeof body === 'string' ? body : JSON.stringify(body),
			}),
			'/sri/importmap',
			clientId ? { clientId } : undefined,
		);

	// Invalid JSON -> 400
	assert.equal((await post('not-json', 'c1')).status, 400);
	// Missing clientId or non-array -> 200 false
	assert.equal(await (await post([[]], undefined)).json(), false);
	assert.equal(await (await post(['bad'], 'c1')).json(), false);
	// Empty entries -> 200 true
	assert.equal(await (await post([[]], 'c1')).json(), true);

	// Valid entries, malformed entries skipped, hash stripped
	assert.equal(
		await (
			await post(
				[
					[
						['https://cdn.example/a.js#frag1', 'sha256-FIRST'],
						['bad', 123],
						['#onlyhash', 'sha256-SKIP'],
						'not-tuple',
					],
				],
				'c1',
			)
		).json(),
		true,
	);
	assert.equal(
		importMapIntegrity('c1', 'https://cdn.example/a.js#frag2'),
		'sha256-FIRST',
	);
	assert.equal(
		importMapIntegrity('c1', 'https://cdn.example/missing.js'),
		null,
	);
	assert.equal(importMapIntegrity(undefined, 'https://cdn.example/a.js'), null);

	// First-wins merge: later map cannot overwrite existing URL integrity
	await post(
		[
			[
				['https://cdn.example/a.js', 'sha256-SECOND'],
				['https://cdn.example/b.js', 'sha256-B'],
			],
		],
		'c1',
	);
	assert.equal(
		importMapIntegrity('c1', 'https://cdn.example/a.js'),
		'sha256-FIRST',
	);
	assert.equal(
		importMapIntegrity('c1', 'https://cdn.example/b.js'),
		'sha256-B',
	);

	// MAP_CLIENTS = 256 LRU eviction
	for (let i = 0; i < 257; i++) {
		await post([[['https://cdn.example/m.js', `sha256-${i}`]]], `mc-${i}`);
	}
	assert.equal(importMapIntegrity('mc-0', 'https://cdn.example/m.js'), null);
	assert.equal(
		importMapIntegrity('mc-1', 'https://cdn.example/m.js'),
		'sha256-1',
	);
	assert.equal(
		importMapIntegrity('mc-256', 'https://cdn.example/m.js'),
		'sha256-256',
	);
});
