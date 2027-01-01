import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadCors() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					exposedHeaders,
					preflightAllows,
					preflightCached,
					corpBlocks,
				} from './src/server/cors.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('exposedHeaders handles safelisted, wildcard credentials, and cookie stripping', async () => {
	const { exposedHeaders } = await loadCors();
	const raw = new Headers({
		'content-type': 'application/json',
		'x-custom': 'val',
		'x-other': 'secret',
		'set-cookie': 'a=1',
		'set-cookie2': 'b=2',
		'access-control-expose-headers': 'X-Custom',
	});

	const named = exposedHeaders(raw, true);
	assert.equal(named.get('content-type'), 'application/json');
	assert.equal(named.get('x-custom'), 'val');
	assert.equal(named.has('x-other'), false);
	assert.equal(named.has('set-cookie'), false);
	assert.equal(named.has('set-cookie2'), false);

	const star = new Headers({
		'x-other': 'visible',
		'set-cookie': 'a=1',
		'access-control-expose-headers': '*',
	});
	assert.equal(exposedHeaders(star, false).get('x-other'), 'visible');
	assert.equal(exposedHeaders(star, false).has('set-cookie'), false);
	assert.equal(exposedHeaders(star, true).has('x-other'), false);
});

test('preflightAllows and preflightCached enforce tokens, wildcards, max-age, partitions, and merging', async () => {
	const { preflightAllows, preflightCached } = await loadCors();
	const origin = 'https://app.example';
	const url = 'https://api.example/data';

	// Non-2xx and invalid token items rejected.
	assert.equal(
		preflightAllows(
			{
				status: 403,
				headers: new Headers({
					'access-control-allow-origin': origin,
					'access-control-allow-methods': 'PUT',
				}),
			},
			origin,
			url,
			false,
			'PUT',
			[],
		),
		false,
	);
	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': '*',
					'access-control-allow-methods': 'PUT',
					'access-control-allow-headers': 'x bad',
				}),
			},
			origin,
			url,
			false,
			'PUT',
			[],
		),
		false,
	);

	// Wildcard header never covers authorization even without credentials.
	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': '*',
					'access-control-allow-methods': '*',
					'access-control-allow-headers': '*',
				}),
			},
			origin,
			url,
			false,
			'DELETE',
			['authorization'],
		),
		false,
	);

	// max-age=0 allows without caching.
	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': '*',
					'access-control-allow-methods': 'PATCH',
					'access-control-max-age': '0',
				}),
			},
			origin,
			url,
			false,
			'PATCH',
			[],
			'part-zero',
		),
		true,
	);
	assert.equal(
		preflightCached(origin, url, false, 'PATCH', [], 'part-zero'),
		false,
	);

	// Cached entry merges methods/headers and isolates partitions.
	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': origin,
					'access-control-allow-credentials': 'true',
					'access-control-allow-methods': 'PUT',
					'access-control-allow-headers': 'X-One',
					'access-control-max-age': '60',
				}),
			},
			origin,
			url,
			true,
			'PUT',
			['x-one'],
			'part-a',
		),
		true,
	);
	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': origin,
					'access-control-allow-credentials': 'true',
					'access-control-allow-methods': 'DELETE',
					'access-control-allow-headers': 'X-Two',
					'access-control-max-age': '60',
				}),
			},
			origin,
			url,
			true,
			'DELETE',
			['x-two'],
			'part-a',
		),
		true,
	);
	assert.equal(
		preflightCached(origin, url, true, 'PUT', ['x-two'], 'part-a'),
		true,
	);
	assert.equal(
		preflightCached(origin, url, true, 'PUT', ['x-one'], 'part-b'),
		false,
	);
});

test('corpBlocks enforces same-origin, same-site, opaque origin, and scheme downgrade rules', async () => {
	const { corpBlocks } = await loadCors();
	const target = new URL('https://cdn.example/img.png');

	const sameOrigin = new Headers({
		'cross-origin-resource-policy': 'same-origin',
	});
	assert.equal(
		corpBlocks(sameOrigin, 'https://cdn.example', target, true),
		false,
	);
	assert.equal(
		corpBlocks(sameOrigin, 'https://other.example', target, false),
		true,
	);

	const sameSite = new Headers({
		'cross-origin-resource-policy': 'same-site',
	});
	assert.equal(
		corpBlocks(sameSite, 'https://app.example', target, true),
		false,
	);
	assert.equal(corpBlocks(sameSite, 'null', target, true), true);
	assert.equal(corpBlocks(sameSite, 'http://app.example', target, true), true);
	assert.equal(corpBlocks(sameSite, 'https://other.test', target, false), true);

	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'cross-origin' }),
			'https://other.test',
			target,
			false,
		),
		false,
	);
});
