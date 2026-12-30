import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const routerMod = await loadTsModule('src/server/Router.ts');
const createServerMod = await loadTsModule('src/server/createServer.ts');
const swMod = await loadTsModule('src/server/serviceWorkers.ts');

test('Router matches literal prefix buckets, regex fallback, and handles 404/500 errors', async () => {
	const Router = routerMod.default;
	const router = new Router('/stomp/');
	router.routes.set(/^\/api\/ping$/, () => routerMod.json(200, { ok: true }));
	router.routes.set(/^\/api\/undef$/, () => routerMod.json(200, undefined));
	router.routes.set(/^\/boom$/, () => {
		throw new Error('handler exploded');
	});
	router.routes.set(/^\/custom\/.+$/, (_req, url) =>
		routerMod.json(200, { matched: url }),
	);

	const okRes = await router.route(
		new Request('https://proxy.example/stomp/api/ping'),
	);
	assert.equal(okRes.status, 200);
	assert.deepEqual(await okRes.json(), { ok: true });

	const undefRes = await router.route(
		new Request('https://proxy.example/stomp/api/undef'),
	);
	assert.equal(undefRes.status, 200);
	assert.equal(await undefRes.text(), 'null');

	const customRes = await router.route(
		new Request('https://proxy.example/stomp/custom/abc'),
	);
	assert.equal(customRes.status, 200);
	assert.deepEqual(await customRes.json(), { matched: '/custom/abc' });

	const notFound = await router.route(
		new Request('https://proxy.example/stomp/missing'),
	);
	assert.equal(notFound.status, 404);

	const boomRes = await router.route(
		new Request('https://proxy.example/stomp/boom'),
	);
	assert.equal(boomRes.status, 500);
});

test('createServer publicSuffix and slotHome return expected values', () => {
	assert.equal(createServerMod.publicSuffix('sub.example.com'), 'com');
	assert.equal(createServerMod.publicSuffix('a.b.co.uk'), 'co.uk');
	assert.equal(createServerMod.publicSuffix('127.0.0.1'), null);

	assert.equal(
		createServerMod.slotHome({
			sites: { home: 'https://home.example', hub: 'https://hub.example' },
		}),
		'https://home.example',
	);
	assert.equal(
		createServerMod.slotHome({
			sites: { hub: 'https://hub.example' },
		}),
		'https://hub.example',
	);
	assert.equal(createServerMod.slotHome({}), undefined);
});

test('serviceWorkers ApiError exposes errorName and info payload', () => {
	const err = new swMod.ApiError('SecurityError', 'denied');
	assert.ok(err instanceof Error);
	assert.equal(err.errorName, 'SecurityError');
	assert.equal(err.message, 'denied');
	assert.deepEqual(err.info, { name: 'SecurityError', message: 'denied' });
});
