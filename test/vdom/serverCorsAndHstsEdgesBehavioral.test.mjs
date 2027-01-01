import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

let seq = 0;

async function loadModules() {
	const entry = `
		export {
			unsafeHeaderNames,
			needsPreflight,
			corsCheck,
			exposedHeaders,
			safelistedHeaders,
			timingAllowed,
			preflightCached,
			preflightAllows,
			corpBlocks,
		} from './src/server/cors.ts';
		export {
			parseHsts,
			ipLiteral,
			hstsURL,
			useHstsRemote,
			hstsUpgrades,
			noteHsts,
			forgetHsts,
			forgetHstsOfSite,
		} from './src/server/hsts.ts';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-cors-hsts.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-store-db',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/storeDB$/ }, () => ({
						path: '__stub_storeDB__',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `export async function openStoreDB() { return null; }`,
						loader: 'js',
					}));
				},
			},
		],
	});

	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}#${++seq}`;
	return import(url);
}

test('cors: unsafe headers, check, exposed/timing, preflight cache/auth/credentials, and corpBlocks', async () => {
	const {
		unsafeHeaderNames,
		needsPreflight,
		corsCheck,
		exposedHeaders,
		safelistedHeaders,
		timingAllowed,
		preflightCached,
		preflightAllows,
		corpBlocks,
	} = await loadModules();

	const h = new Headers({
		accept: 'text/plain',
		'content-type': 'text/plain; charset=utf-8',
		range: 'bytes=0-10',
		'x-b': '1',
		'x-a': '2',
		'x-proxy': 'skip',
	});
	const unsafe = unsafeHeaderNames(h, (n) => n === 'x-proxy');
	assert.deepEqual(unsafe, ['x-a', 'x-b']);
	assert.equal(needsPreflight('GET', []), false);
	assert.equal(needsPreflight('POST', []), false);
	assert.equal(needsPreflight('PUT', []), true);
	assert.equal(needsPreflight('GET', unsafe), true);

	// Invalid range and JSON content-type are unsafe
	assert.deepEqual(
		unsafeHeaderNames(
			new Headers({
				range: 'bytes=10-5',
				'content-type': 'application/json',
			}),
			() => false,
		),
		['content-type', 'range'],
	);

	// corsCheck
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

	// exposedHeaders never exposes set-cookie; wildcard ignored with credentials
	const respH = new Headers({
		'content-type': 'application/json',
		'x-custom': 'yes',
		'set-cookie': 'a=1',
		'access-control-expose-headers': '*',
	});
	assert.equal(exposedHeaders(respH, false).get('x-custom'), 'yes');
	assert.equal(exposedHeaders(respH, false).get('set-cookie'), null);
	assert.equal(exposedHeaders(respH, true).get('x-custom'), null);
	assert.equal(safelistedHeaders(respH).length, 1);

	// timingAllowed
	assert.equal(
		timingAllowed(
			new Headers({
				'timing-allow-origin': 'https://x.example, https://a.example',
			}),
			'https://a.example',
		),
		true,
	);
	assert.equal(
		timingAllowed(
			new Headers({ 'timing-allow-origin': 'https://x.example' }),
			'https://a.example',
		),
		false,
	);

	// preflightAllows + preflightCached + authorization never covered by '*'
	const realNow = performance.now.bind(performance);
	let fakeNow = 1000;
	performance.now = () => fakeNow;
	try {
		assert.equal(
			preflightAllows(
				{
					status: 204,
					headers: new Headers({
						'access-control-allow-origin': '*',
						'access-control-allow-methods': 'DELETE, *',
						'access-control-allow-headers': '*',
						'access-control-max-age': '10',
					}),
				},
				'https://a.example',
				'https://api.example/v1',
				false,
				'DELETE',
				['x-foo'],
				'p1',
			),
			true,
		);
		assert.equal(
			preflightCached(
				'https://a.example',
				'https://api.example/v1',
				false,
				'DELETE',
				['x-foo'],
				'p1',
			),
			true,
		);
		assert.equal(
			preflightCached(
				'https://a.example',
				'https://api.example/v1',
				false,
				'DELETE',
				['x-foo'],
				'p2',
			),
			false,
		);
		assert.equal(
			preflightCached(
				'https://a.example',
				'https://api.example/v1',
				false,
				'POST',
				['authorization'],
				'p1',
			),
			false,
		);

		// Invalid token rejected
		assert.equal(
			preflightAllows(
				{
					status: 204,
					headers: new Headers({
						'access-control-allow-origin': '*',
						'access-control-allow-methods': 'GET, bad method',
					}),
				},
				'https://a.example',
				'https://api.example/v2',
				false,
				'GET',
				[],
			),
			false,
		);

		fakeNow += 10_001;
		assert.equal(
			preflightCached(
				'https://a.example',
				'https://api.example/v1',
				false,
				'DELETE',
				['x-foo'],
				'p1',
			),
			false,
		);
	} finally {
		performance.now = realNow;
	}

	// corpBlocks
	const targetHttps = new URL('https://cdn.example/a.png');
	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-origin' }),
			'https://other.example',
			targetHttps,
			false,
		),
		true,
	);
	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-origin' }),
			'https://cdn.example',
			targetHttps,
			true,
		),
		false,
	);
	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-site' }),
			'http://sub.cdn.example',
			targetHttps,
			true,
		),
		true,
	);
	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-site' }),
			'null',
			targetHttps,
			true,
		),
		true,
	);
	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-site' }),
			'https://sub.cdn.example',
			targetHttps,
			true,
		),
		false,
	);
});

test('hsts: remote store note/upgrade/subdomains/expiry/forgetHstsOfSite', async () => {
	const {
		useHstsRemote,
		hstsUpgrades,
		noteHsts,
		forgetHsts,
		forgetHstsOfSite,
	} = await loadModules();

	const db = new Map();
	useHstsRemote({
		async get(_store, key) {
			return db.get(key);
		},
		async put(_store, value, key) {
			db.set(key, value);
		},
		async delete(_store, key) {
			db.delete(key);
		},
		async getAll() {
			return [...db.values()];
		},
		async clear() {
			db.clear();
		},
	});

	const realDateNow = Date.now;
	let fakeNow = 1_700_000_000_000;
	Date.now = () => fakeNow;

	try {
		const p1 = 'https://top.example';
		const p2 = 'https://other.example';

		// Ignored on http: or IP literal
		await noteHsts(p1, new URL('http://sec.example/'), 'max-age=3600');
		await noteHsts(p1, new URL('https://127.0.0.1/'), 'max-age=3600');
		assert.equal(db.size, 0);

		await noteHsts(
			p1,
			new URL('https://sec.example/'),
			'max-age=3600; includeSubDomains',
		);
		assert.equal(await hstsUpgrades(p1, 'sec.example'), true);
		assert.equal(await hstsUpgrades(p1, 'api.sec.example'), true);
		assert.equal(await hstsUpgrades(p2, 'sec.example'), false);

		// Entry set in partition top.example for third.example
		await noteHsts(p1, new URL('https://third.example/'), 'max-age=3600');
		await noteHsts(p2, new URL('https://keep.example/'), 'max-age=3600');

		// forgetHstsOfSite drops both sec.example (host match) and third.example (partition top match)
		const domainOf = (host) => host.split('.').slice(-2).join('.');
		await forgetHstsOfSite('top.example', domainOf);
		assert.equal(await hstsUpgrades(p1, 'third.example'), false);
		assert.equal(await hstsUpgrades(p1, 'sec.example'), false);
		assert.equal(await hstsUpgrades(p2, 'keep.example'), true);

		// max-age=0 forgets keep.example
		await noteHsts(p2, new URL('https://keep.example/'), 'max-age=0');
		assert.equal(await hstsUpgrades(p2, 'keep.example'), false);

		// Expired entry is dropped on lookup
		await noteHsts(p2, new URL('https://ttl.example/'), 'max-age=10');
		fakeNow += 10_001;
		assert.equal(await hstsUpgrades(p2, 'ttl.example'), false);

		// Clear all
		await noteHsts(p2, new URL('https://final.example/'), 'max-age=3600');
		await forgetHsts();
		assert.equal(db.size, 0);
	} finally {
		Date.now = realDateNow;
	}
});
