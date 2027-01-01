import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					unsafeHeaderNames,
					needsPreflight,
					corsCheck,
					exposedHeaders,
					timingAllowed,
					corpBlocks,
				} from './src/server/cors.ts';
				export { parseHsts, ipLiteral, hstsURL } from './src/server/hsts.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('cors.ts handles preflight checks, ACAO matching, exposedHeaders, timingAllowed, and corpBlocks', async () => {
	const {
		unsafeHeaderNames,
		needsPreflight,
		corsCheck,
		exposedHeaders,
		timingAllowed,
		corpBlocks,
	} = await loadModules();

	const noIgnore = () => false;
	assert.deepEqual(
		unsafeHeaderNames(new Headers({ 'content-type': 'text/plain' }), noIgnore),
		[],
	);
	assert.deepEqual(
		unsafeHeaderNames(new Headers({ 'x-custom': '1' }), noIgnore),
		['x-custom'],
	);
	assert.equal(needsPreflight('GET', []), false);
	assert.equal(needsPreflight('DELETE', []), true);
	assert.equal(needsPreflight('GET', ['x-custom']), true);

	assert.equal(
		corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			'https://app.example',
			false,
		),
		true,
	);
	assert.equal(
		corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			'https://app.example',
			true,
		),
		false,
	);
	assert.equal(
		corsCheck(
			new Headers({
				'access-control-allow-origin': 'https://app.example',
				'access-control-allow-credentials': 'true',
			}),
			'https://app.example',
			true,
		),
		true,
	);

	const exposed = exposedHeaders(
		new Headers({
			'access-control-expose-headers': 'X-One, X-Two',
			'x-one': '1',
			'x-two': '2',
			'x-secret': '3',
			'set-cookie': 'a=1',
		}),
		false,
	);
	assert.equal(exposed.get('x-one'), '1');
	assert.equal(exposed.get('x-two'), '2');
	assert.equal(exposed.get('x-secret'), null);
	assert.equal(exposed.get('set-cookie'), null);

	assert.equal(
		timingAllowed(
			new Headers({ 'timing-allow-origin': 'https://app.example' }),
			'https://app.example',
		),
		true,
	);
	assert.equal(
		timingAllowed(
			new Headers({ 'timing-allow-origin': 'https://other.example' }),
			'https://app.example',
		),
		false,
	);

	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-origin' }),
			'https://a.example',
			new URL('https://b.example/r'),
			false,
		),
		true,
	);
	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'cross-origin' }),
			'https://a.example',
			new URL('https://b.example/r'),
			false,
		),
		false,
	);
});

test('hsts.ts parses Strict-Transport-Security directives and upgrades HTTP URLs', async () => {
	const { parseHsts, ipLiteral, hstsURL } = await loadModules();

	assert.deepEqual(parseHsts('max-age=31536000; includeSubDomains'), {
		maxAge: 31536000,
		includeSubDomains: true,
	});
	assert.deepEqual(parseHsts('max-age=0'), {
		maxAge: 0,
		includeSubDomains: false,
	});
	assert.equal(parseHsts(null), null);
	assert.equal(parseHsts('includeSubDomains'), null);

	assert.equal(ipLiteral('127.0.0.1'), true);
	assert.equal(ipLiteral('[::1]'), true);
	assert.equal(ipLiteral('example.com'), false);

	assert.equal(
		hstsURL(new URL('http://example.com:80/a')).href,
		'https://example.com/a',
	);
	assert.equal(
		hstsURL(new URL('http://example.com:8080/a')).href,
		'https://example.com:8080/a',
	);
	assert.equal(
		hstsURL(new URL('https://example.com/a')).href,
		'https://example.com/a',
	);
});
