import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFetchHelpers() {
	const stubs = {
		'../Client': 'export default class Client {}',
		'../Module': 'export default class Module {}',
		'../nativeErrors':
			'export function failsToParse() { return false; } export function withStack(e) { return e; }',
		'../ownCollections': `
			export class LazyWeakMap {
				constructor() { this.m = new WeakMap(); }
				get(k) { return this.m.get(k); }
				set(k, v) { return this.m.set(k, v); }
			}
			export class LazyWeakSet {
				constructor() { this.s = new WeakSet(); }
				add(v) { return this.s.add(v); }
				has(v) { return this.s.has(v); }
			}
		`,
		'../requestVerdict': 'export function requestRefused() { return false; }',
		'./Proxy': `
			export default class ProxyModule {}
			export function catchRequiredArguments() {}
			export function memberName() { return ''; }
			export function ownerOf() { return null; }
		`,
		'./Unroute': 'export function unrouteURL(u) { return u; }',
	};
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/modules/Fetch.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-fetch-deps',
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

async function loadMessageConstants() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/transport/messages.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('Fetch helpers filter proxy headers and Server-Timing metrics', async () => {
	const {
		isStompHeader,
		withoutProxyMetrics,
		jarChanges,
		opaqueCopy,
		opaqueMarked,
		pageHeaderRecord,
	} = await loadFetchHelpers();
	const { JAR_MARKER, OPAQUE_COPY_HEADER, OPAQUE_MARKER, TIMING_ONLY_MARKER } =
		await loadMessageConstants();

	assert.equal(isStompHeader('x-stomp-foo'), true);
	assert.equal(isStompHeader('X-Stomp-Bar'), true);
	assert.equal(isStompHeader('x-stomp-'), false);
	assert.equal(isStompHeader('content-type'), false);

	assert.equal(withoutProxyMetrics(`${TIMING_ONLY_MARKER}`), null);
	assert.equal(withoutProxyMetrics(`app;dur=5, ${OPAQUE_MARKER}`), 'app;dur=5');
	assert.equal(withoutProxyMetrics(OPAQUE_MARKER), null);

	const jarResp = new Response('ok', {
		headers: {
			'server-timing': `app;dur=1, ${JAR_MARKER};desc="a.example b.example"`,
		},
	});
	assert.deepEqual(jarChanges(jarResp), ['a.example', 'b.example']);
	assert.deepEqual(jarChanges(new Response('ok')), []);
	assert.deepEqual(jarChanges({}), []);

	assert.equal(
		opaqueCopy(
			new Response('ok', { headers: { [OPAQUE_COPY_HEADER]: 'opaque' } }),
		),
		true,
	);
	assert.equal(opaqueCopy(new Response('ok')), false);
	assert.equal(
		opaqueMarked(
			new Response('ok', { headers: { 'server-timing': OPAQUE_MARKER } }),
		),
		true,
	);
	assert.equal(opaqueMarked(new Response('ok')), false);

	const record = pageHeaderRecord(
		new Headers({ 'x-stomp-secret': '1', 'x-app': 'yes' }),
		{ 'x-added': '2' },
	);
	assert.equal(Object.getPrototypeOf(record), null);
	assert.deepEqual({ ...record }, { 'x-app': 'yes', 'x-added': '2' });
});

test('recordResponse, adoptTypeMark, and cacheableResponse round-trip type and url', async () => {
	const {
		recordResponse,
		recordedType,
		recordedURL,
		adoptTypeMark,
		cacheableResponse,
	} = await loadFetchHelpers();
	const { RESPONSE_TYPE_HEADER } = await loadMessageConstants();

	const plain = new Response('body');
	assert.equal(cacheableResponse(plain), plain);
	assert.equal(cacheableResponse('not-a-response'), 'not-a-response');

	recordResponse(plain, 'cors', 'https://cdn.example/data.json');
	assert.equal(recordedType(plain), 'cors');
	assert.equal(recordedURL(plain), 'https://cdn.example/data.json');

	const cached = cacheableResponse(plain);
	assert.ok(cached instanceof Response);
	assert.equal(
		cached.headers.get(RESPONSE_TYPE_HEADER),
		'cors https://cdn.example/data.json',
	);
	assert.equal(await cached.text(), 'body');

	const fresh = new Response('x', {
		headers: {
			[RESPONSE_TYPE_HEADER]: 'opaque https://other.example/img.png',
		},
	});
	assert.equal(adoptTypeMark(fresh), true);
	assert.equal(recordedType(fresh), 'opaque');
	assert.equal(recordedURL(fresh), 'https://other.example/img.png');
	assert.equal(adoptTypeMark(new Response('y')), false);
	assert.equal(adoptTypeMark({}), false);
});
