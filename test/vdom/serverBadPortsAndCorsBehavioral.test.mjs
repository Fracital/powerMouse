import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { badPort } from './src/server/badPorts.ts';
				export * as cors from './src/server/cors.ts';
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

test('badPort blocks Fetch bad ports and allows standard or custom ports', async () => {
	const { badPort } = await loadModules();
	assert.equal(badPort(new URL('https://example.com/')), false);
	assert.equal(badPort(new URL('http://example.com:8080/')), false);
	assert.equal(badPort(new URL('https://example.com:22/')), true);
	assert.equal(badPort(new URL('http://example.com:25/')), true);
	assert.equal(badPort(new URL('http://example.com:6000/')), true);
	assert.equal(badPort(new URL('https://example.com:10080/')), true);
});

test('cors checks preflights, header safelisting, exposed headers, timing, cache, and CORP', async () => {
	const { cors } = await loadModules();

	assert.deepEqual(
		cors.unsafeHeaderNames(
			new Headers({
				accept: '*/*',
				'content-type': 'text/plain; charset=utf-8',
				'x-custom': '1',
			}),
			() => false,
		),
		['x-custom'],
	);
	assert.equal(cors.needsPreflight('GET', []), false);
	assert.equal(cors.needsPreflight('PUT', []), true);
	assert.equal(cors.needsPreflight('POST', ['x-custom']), true);

	assert.equal(
		cors.corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			'https://a.test',
			false,
		),
		true,
	);
	assert.equal(
		cors.corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			'https://a.test',
			true,
		),
		false,
	);
	assert.equal(
		cors.corsCheck(
			new Headers({
				'access-control-allow-origin': 'https://a.test',
				'access-control-allow-credentials': 'true',
			}),
			'https://a.test',
			true,
		),
		true,
	);

	// exposedHeaders never exposes set-cookie and ignores * with credentials.
	const raw = new Headers([
		['content-type', 'application/json'],
		['x-foo', '1'],
		['set-cookie', 'a=1'],
		['access-control-expose-headers', '*'],
	]);
	assert.equal(cors.exposedHeaders(raw, false).get('x-foo'), '1');
	assert.equal(cors.exposedHeaders(raw, false).get('set-cookie'), null);
	assert.equal(cors.exposedHeaders(raw, true).get('x-foo'), null);

	assert.equal(
		cors.timingAllowed(
			new Headers({ 'timing-allow-origin': 'https://b.test, https://a.test' }),
			'https://a.test',
		),
		true,
	);

	// Preflight cache stores and matches allowed methods/headers per partition.
	const allowed = cors.preflightAllows(
		{
			status: 204,
			headers: new Headers({
				'access-control-allow-origin': 'https://a.test',
				'access-control-allow-methods': 'PUT',
				'access-control-allow-headers': 'x-token',
				'access-control-max-age': '60',
			}),
		},
		'https://a.test',
		'https://api.test/item',
		false,
		'PUT',
		['x-token'],
		'part-1',
	);
	assert.equal(allowed, true);
	assert.equal(
		cors.preflightCached(
			'https://a.test',
			'https://api.test/item',
			false,
			'PUT',
			['x-token'],
			'part-1',
		),
		true,
	);
	assert.equal(
		cors.preflightCached(
			'https://a.test',
			'https://api.test/item',
			false,
			'PUT',
			['x-token'],
			'part-2',
		),
		false,
	);

	assert.equal(
		cors.corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-origin' }),
			'https://a.test',
			new URL('https://b.test/img.png'),
			false,
		),
		true,
	);
	assert.equal(
		cors.corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-site' }),
			'http://sub.a.test',
			new URL('https://a.test/img.png'),
			true,
		),
		true,
	);
});
