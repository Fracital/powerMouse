import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCors() {
	const entry = path.resolve('src/server/cors.ts');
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

test('safelistedHeaders, timingAllowed, and corpBlocks enforce CORS/CORP rules', async () => {
	const { safelistedHeaders, timingAllowed, corpBlocks } = await loadCors();

	const h = new Headers({
		'cache-control': 'max-age=10',
		'content-type': 'text/plain',
		'x-secret': 'nope',
		'access-control-expose-headers': '*',
	});
	assert.deepEqual(safelistedHeaders(h), [
		['cache-control', 'max-age=10'],
		['content-type', 'text/plain'],
	]);

	assert.equal(timingAllowed(new Headers(), 'https://a.test'), false);
	assert.equal(
		timingAllowed(
			new Headers({ 'timing-allow-origin': '*' }),
			'https://a.test',
		),
		true,
	);
	assert.equal(
		timingAllowed(
			new Headers({ 'timing-allow-origin': 'https://b.test, https://a.test' }),
			'https://a.test',
		),
		true,
	);
	assert.equal(
		timingAllowed(
			new Headers({ 'timing-allow-origin': 'https://c.test' }),
			'https://a.test',
		),
		false,
	);

	const target = new URL('https://sub.example.test/res');
	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-origin' }),
			'https://other.example.test',
			target,
			true,
		),
		true,
	);
	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-origin' }),
			'https://sub.example.test',
			target,
			true,
		),
		false,
	);
	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-site' }),
			'http://sub.example.test',
			target,
			true,
		),
		true,
	);
	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-site' }),
			'null',
			target,
			true,
		),
		true,
	);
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

test('preflightAllows validates tokens/wildcards and merges cached allowances per partition', async () => {
	const { preflightAllows, preflightCached } = await loadCors();
	const origin = 'https://app.test';
	const url = 'https://api.test/data';

	// Rejects non-2xx and invalid token names
	assert.equal(
		preflightAllows(
			{
				status: 403,
				headers: new Headers({ 'access-control-allow-origin': origin }),
			},
			origin,
			url,
			false,
			'PUT',
			[],
			'p1',
		),
		false,
	);
	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': origin,
					'access-control-allow-methods': 'PUT, bad method',
				}),
			},
			origin,
			url,
			false,
			'PUT',
			[],
			'p1',
		),
		false,
	);

	// Wildcard allows custom header without credentials, never authorization
	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': '*',
					'access-control-allow-methods': '*',
					'access-control-allow-headers': '*',
					'access-control-max-age': '0',
				}),
			},
			origin,
			url,
			false,
			'DELETE',
			['authorization'],
			'p1',
		),
		false,
	);
	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': '*',
					'access-control-allow-methods': '*',
					'access-control-allow-headers': '*',
					'access-control-max-age': '0',
				}),
			},
			origin,
			url,
			false,
			'DELETE',
			['x-token'],
			'p1',
		),
		true,
	);
	// max-age=0 must not cache
	assert.equal(
		preflightCached(origin, url, false, 'DELETE', ['x-token'], 'p1'),
		false,
	);

	// Caching + partition isolation + merging second live preflight
	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': origin,
					'access-control-allow-methods': 'PUT',
					'access-control-allow-headers': 'x-one',
					'access-control-max-age': '60',
				}),
			},
			origin,
			url,
			false,
			'PUT',
			['x-one'],
			'p-merge',
		),
		true,
	);
	assert.equal(
		preflightCached(origin, url, false, 'PUT', ['x-one'], 'p-merge'),
		true,
	);
	assert.equal(
		preflightCached(origin, url, false, 'PUT', ['x-one'], 'p-other'),
		false,
	);

	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': origin,
					'access-control-allow-methods': 'PATCH',
					'access-control-allow-headers': 'x-two',
					'access-control-max-age': '60',
				}),
			},
			origin,
			url,
			false,
			'PATCH',
			['x-two'],
			'p-merge',
		),
		true,
	);
	assert.equal(
		preflightCached(origin, url, false, 'PUT', ['x-one', 'x-two'], 'p-merge'),
		true,
	);
});
