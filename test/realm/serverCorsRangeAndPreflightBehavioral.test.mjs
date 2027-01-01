import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCors() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/cors.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('unsafeHeaderNames and needsPreflight handle Range, custom headers, and methods', async () => {
	const { unsafeHeaderNames, needsPreflight } = await loadCors();
	const none = () => false;

	assert.deepEqual(
		unsafeHeaderNames(new Headers({ range: 'bytes=0-100' }), none),
		[],
	);
	assert.deepEqual(
		unsafeHeaderNames(new Headers({ range: 'bytes=-100' }), none),
		['range'],
	);
	assert.deepEqual(
		unsafeHeaderNames(new Headers({ range: 'items=0-5' }), none),
		['range'],
	);
	assert.deepEqual(
		unsafeHeaderNames(
			new Headers({ 'x-b': '1', 'x-a': '2', accept: 'text/plain' }),
			none,
		),
		['x-a', 'x-b'],
	);

	assert.equal(needsPreflight('GET', []), false);
	assert.equal(needsPreflight('POST', []), false);
	assert.equal(needsPreflight('GET', ['range']), true);
	assert.equal(needsPreflight('PUT', []), true);
	assert.equal(needsPreflight('DELETE', []), true);
});

test('corsCheck, exposedHeaders, and preflightAllows enforce ACAO/ACAM/ACAH rules', async () => {
	const { corsCheck, exposedHeaders, preflightAllows } = await loadCors();

	const origin = 'https://app.example';
	assert.equal(
		corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			origin,
			false,
		),
		true,
	);
	assert.equal(
		corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			origin,
			true,
		),
		false,
	);
	assert.equal(
		corsCheck(
			new Headers({
				'access-control-allow-origin': origin,
				'access-control-allow-credentials': 'true',
			}),
			origin,
			true,
		),
		true,
	);
	assert.equal(
		corsCheck(
			new Headers({ 'access-control-allow-origin': 'https://other.example' }),
			origin,
			false,
		),
		false,
	);

	const exp = exposedHeaders(
		new Headers({
			'content-type': 'application/json',
			'x-custom': 'ok',
			'x-hidden': 'no',
			'set-cookie': 'a=1',
			'access-control-expose-headers': 'X-Custom',
		}),
		false,
	);
	assert.equal(exp.get('content-type'), 'application/json');
	assert.equal(exp.get('x-custom'), 'ok');
	assert.equal(exp.get('x-hidden'), null);
	assert.equal(exp.get('set-cookie'), null);

	// Preflight allows PUT + x-tok with matching ACAO/ACAM/ACAH
	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': origin,
					'access-control-allow-methods': 'PUT, PATCH',
					'access-control-allow-headers': 'x-tok',
				}),
			},
			origin,
			'https://api.example/v1',
			false,
			'PUT',
			['x-tok'],
		),
		true,
	);
	// Wildcard ACAM/ACAH denied when credentials=true
	assert.equal(
		preflightAllows(
			{
				status: 204,
				headers: new Headers({
					'access-control-allow-origin': origin,
					'access-control-allow-credentials': 'true',
					'access-control-allow-methods': '*',
					'access-control-allow-headers': '*',
				}),
			},
			origin,
			'https://api.example/v2',
			true,
			'DELETE',
			['x-tok'],
		),
		false,
	);
	// Authorization is never covered by wildcard ACAH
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
			'https://api.example/v3',
			false,
			'GET',
			['authorization'],
		),
		false,
	);
});
