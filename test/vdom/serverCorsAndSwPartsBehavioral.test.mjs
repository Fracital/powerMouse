import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	unsafeHeaderNames,
	needsPreflight,
	corsCheck,
	exposedHeaders,
	safelistedHeaders,
	timingAllowed,
	preflightAllows,
	preflightCached,
	corpBlocks,
} = await loadModule('src/server/cors.ts');
const { swPart } = await loadModule('src/server/swParts.ts');

describe('src/server/cors', () => {
	test('computes unsafe headers, preflight requirement, and corsCheck', () => {
		const safe = new Headers({
			accept: 'application/json',
			'accept-language': 'en-US, en;q=0.9',
			'content-type': 'text/plain; charset=utf-8',
			range: 'bytes=0-100',
		});
		assert.deepEqual(
			unsafeHeaderNames(safe, () => false),
			[],
		);
		assert.equal(needsPreflight('GET', []), false);
		assert.equal(needsPreflight('PUT', []), true);

		const unsafe = new Headers({
			'x-b': '1',
			'x-a': '2',
			'content-type': 'application/json',
			'x-ignored': '3',
		});
		assert.deepEqual(
			unsafeHeaderNames(unsafe, (name) => name === 'x-ignored'),
			['content-type', 'x-a', 'x-b'],
		);

		assert.equal(
			corsCheck(
				new Headers({ 'access-control-allow-origin': '*' }),
				'https://a.example',
				false,
			),
			true,
		);
		assert.equal(
			corsCheck(
				new Headers({ 'access-control-allow-origin': '*' }),
				'https://a.example',
				true,
			),
			false,
		);
		assert.equal(
			corsCheck(
				new Headers({
					'access-control-allow-origin': 'https://a.example',
					'access-control-allow-credentials': 'true',
				}),
				'https://a.example',
				true,
			),
			true,
		);
	});

	test('filters exposed/safelisted headers, timingAllowed, preflight cache, and corpBlocks', () => {
		const resHeaders = new Headers({
			'content-type': 'application/json',
			'x-custom': 'yes',
			'set-cookie': 'a=1',
			'access-control-expose-headers': 'X-Custom',
			'timing-allow-origin': 'https://b.example, https://a.example',
		});
		const exposed = exposedHeaders(resHeaders, false);
		assert.equal(exposed.get('content-type'), 'application/json');
		assert.equal(exposed.get('x-custom'), 'yes');
		assert.equal(exposed.get('set-cookie'), null);

		assert.deepEqual(safelistedHeaders(resHeaders), [
			['content-type', 'application/json'],
		]);
		assert.equal(timingAllowed(resHeaders, 'https://a.example'), true);
		assert.equal(timingAllowed(resHeaders, 'https://c.example'), false);

		const pfRes = {
			status: 204,
			headers: new Headers({
				'access-control-allow-origin': 'https://a.example',
				'access-control-allow-methods': 'PUT',
				'access-control-allow-headers': 'x-token',
				'access-control-max-age': '60',
			}),
		};
		assert.equal(
			preflightAllows(
				pfRes,
				'https://a.example',
				'https://api.example/item',
				false,
				'PUT',
				['x-token'],
				'p1',
			),
			true,
		);
		assert.equal(
			preflightCached(
				'https://a.example',
				'https://api.example/item',
				false,
				'PUT',
				['x-token'],
				'p1',
			),
			true,
		);
		assert.equal(
			preflightCached(
				'https://a.example',
				'https://api.example/item',
				false,
				'DELETE',
				['x-token'],
				'p1',
			),
			false,
		);

		assert.equal(
			corpBlocks(
				new Headers({ 'cross-origin-resource-policy': 'same-origin' }),
				'https://a.example',
				new URL('https://b.example/x'),
				false,
			),
			true,
		);
		assert.equal(
			corpBlocks(
				new Headers({ 'cross-origin-resource-policy': 'same-site' }),
				'http://a.example',
				new URL('https://sub.a.example/x'),
				true,
			),
			true,
		);
	});
});

describe('src/server/swParts', () => {
	test('reads named comment parts, restores escaped */, and throws for missing parts', () => {
		globalThis.__stompSwParts = new Function(
			'/*\u0002alpha\u0003hello *\u0001/ world\u0002beta\u0003second*/',
		);
		try {
			assert.equal(swPart('alpha'), 'hello */ world');
			assert.equal(swPart('beta'), 'second');
			assert.throws(() => swPart('missing'), /carries no part 'missing'/);
		} finally {
			delete globalThis.__stompSwParts;
		}
	});
});
