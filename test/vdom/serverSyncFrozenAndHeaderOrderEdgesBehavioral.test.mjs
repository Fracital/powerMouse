import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

let instanceSeq = 0;

async function loadModules() {
	const entry = `
		// instance ${++instanceSeq}
		export {
			syncFrozen,
			knowSyncFrozen,
			learnSyncFrozen,
			syncSeed,
		} from './src/server/syncFrozen.ts';
		export {
			CHROME_ACCEPT_ENCODING,
			chromePriority,
			queueUrgency,
			chromeOrderedHeaders,
		} from './src/server/headerOrder.ts';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-syncfrozen-headerorder.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-suffix',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/suffix$/ }, () => ({
						path: '__stub_suffix__',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export function getPublicSuffix(host) {
								const parts = host.split('.');
								return parts.length >= 2 ? parts.slice(-2).join('.') : host;
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});

	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}#${instanceSeq}`;
	return import(url);
}

test('syncFrozen: knowSyncFrozen retry/remember lifecycle and syncSeed partitioning with error fallbacks', async () => {
	// Instance 1: retries null and rejection before persisting boolean true
	const mod1 = await loadModules();
	assert.equal(mod1.syncFrozen(), undefined);
	assert.equal(
		await mod1.syncSeed(
			new URL('https://a.example/'),
			'https://a.example',
			false,
			null,
			undefined,
		),
		undefined,
	);

	let askCount = 0;
	const remembered = [];
	const asker = async () => {
		askCount++;
		if (askCount === 1) return null;
		if (askCount === 2) throw new Error('probe failed');
		return true;
	};
	mod1.knowSyncFrozen(undefined, asker, (v) => remembered.push(v));
	await mod1.learnSyncFrozen();
	await Promise.resolve();
	assert.equal(mod1.syncFrozen(), undefined);
	// Second attempt rejects
	await mod1.learnSyncFrozen();
	await Promise.resolve();
	assert.equal(mod1.syncFrozen(), undefined);
	// Third attempt resolves true and calls remember
	await mod1.learnSyncFrozen();
	await Promise.resolve();
	assert.equal(mod1.syncFrozen(), true);
	assert.deepEqual(remembered, [true]);

	// Once known, further asks are no-ops
	await mod1.learnSyncFrozen();
	assert.equal(askCount, 3);

	// syncSeed first-party and cross-site partitioned
	const cookieCalls = [];
	const cookies = {
		async get(href, opts) {
			cookieCalls.push({ href, opts });
			return [['sid', '123']];
		},
	};
	const storage = {
		localStorage: {
			async getAll(key) {
				return { k: `local:${key}` };
			},
		},
		sessionStorage: {
			async getAll(key) {
				return { k: `session:${key}` };
			},
		},
	};

	const fp = await mod1.syncSeed(
		new URL('https://app.example/page'),
		'https://app.example',
		false,
		cookies,
		storage,
	);
	assert.deepEqual(fp, {
		key: 'https://app.example',
		cookies: [['sid', '123']],
		local: { k: 'local:https://app.example' },
		session: { k: 'session:https://app.example' },
	});
	assert.deepEqual(cookieCalls[0], {
		href: 'https://app.example/page',
		opts: {},
	});

	const xsite = await mod1.syncSeed(
		new URL('https://sub.frame.example/embed'),
		'https://top.example',
		true,
		cookies,
		storage,
	);
	assert.equal(xsite.key, 'https://sub.frame.example^https://top.example');
	assert.deepEqual(cookieCalls[1].opts, {
		partitionKey: 'https://top.example',
		site: 'cross-site',
	});

	// Rejecting cookies/storage fall back cleanly to [] / undefined
	const failingCookies = {
		async get() {
			throw new Error('jar down');
		},
	};
	const failingStorage = {
		localStorage: {
			async getAll() {
				throw new Error('ls down');
			},
		},
		sessionStorage: {
			async getAll() {
				throw new Error('ss down');
			},
		},
	};
	const fallback = await mod1.syncSeed(
		new URL('https://app.example/'),
		'https://app.example',
		false,
		failingCookies,
		failingStorage,
	);
	assert.deepEqual(fallback, {
		key: 'https://app.example',
		cookies: [],
		local: undefined,
		session: undefined,
	});

	// Instance 2: pre-known false never asks and returns undefined from syncSeed
	const mod2 = await loadModules();
	let called2 = 0;
	mod2.knowSyncFrozen(
		false,
		async () => {
			called2++;
			return true;
		},
		() => {},
	);
	await mod2.learnSyncFrozen();
	assert.equal(mod2.syncFrozen(), false);
	assert.equal(called2, 0);
	assert.equal(
		await mod2.syncSeed(
			new URL('https://a.example/'),
			'https://a.example',
			false,
			cookies,
			storage,
		),
		undefined,
	);
});

test('headerOrder: chromePriority, queueUrgency, and chromeOrderedHeaders shapes', async () => {
	const {
		CHROME_ACCEPT_ENCODING,
		chromePriority,
		queueUrgency,
		chromeOrderedHeaders,
	} = await loadModules();

	assert.equal(CHROME_ACCEPT_ENCODING, 'gzip, deflate, br, zstd');

	assert.equal(
		chromePriority({
			navigation: true,
			destination: 'document',
			mode: 'navigate',
			method: 'GET',
		}),
		'u=0, i',
	);
	assert.equal(
		chromePriority({
			navigation: false,
			destination: 'style',
			mode: 'no-cors',
			method: 'GET',
		}),
		'u=0',
	);
	assert.equal(
		chromePriority({
			navigation: false,
			destination: 'font',
			mode: 'cors',
			method: 'GET',
		}),
		'u=0',
	);
	assert.equal(
		chromePriority({
			navigation: false,
			destination: 'script',
			mode: 'no-cors',
			method: 'GET',
		}),
		null,
	);
	assert.equal(
		chromePriority({
			navigation: false,
			destination: 'serviceworker',
			mode: 'same-origin',
			method: 'GET',
		}),
		null,
	);
	assert.equal(
		chromePriority({
			navigation: false,
			destination: 'image',
			mode: 'no-cors',
			method: 'GET',
		}),
		'i',
	);
	assert.equal(
		chromePriority({
			navigation: false,
			destination: 'worker',
			mode: 'same-origin',
			method: 'GET',
		}),
		'u=4, i',
	);
	assert.equal(
		chromePriority({
			navigation: false,
			destination: 'empty',
			mode: 'cors',
			method: 'GET',
		}),
		'u=1, i',
	);

	assert.equal(
		queueUrgency({
			navigation: true,
			destination: 'document',
			mode: 'navigate',
			method: 'GET',
		}),
		0,
	);
	assert.equal(
		queueUrgency({
			navigation: false,
			destination: 'style',
			mode: 'no-cors',
			method: 'GET',
		}),
		0,
	);
	assert.equal(
		queueUrgency({
			navigation: false,
			destination: 'script',
			mode: 'no-cors',
			method: 'GET',
		}),
		2,
	);
	assert.equal(
		queueUrgency({
			navigation: false,
			destination: 'image',
			mode: 'no-cors',
			method: 'GET',
		}),
		3,
	);
	assert.equal(
		queueUrgency({
			navigation: false,
			destination: 'report',
			mode: 'no-cors',
			method: 'POST',
		}),
		4,
	);
	assert.equal(
		queueUrgency({
			navigation: false,
			destination: 'empty',
			mode: 'cors',
			method: 'GET',
		}),
		1,
	);

	// Preflight: Sec-Fetch-Mode before Sec-Fetch-Site, no auto Cache-Control
	const preflightHeaders = chromeOrderedHeaders(
		new Headers({
			accept: '*/*',
			'access-control-request-method': 'POST',
			origin: 'https://a.example',
			'user-agent': 'UA',
			'sec-fetch-site': 'cross-site',
			'sec-fetch-mode': 'cors',
			'sec-fetch-dest': 'empty',
			'x-custom-foo': 'bar',
		}),
		{
			navigation: false,
			destination: 'empty',
			mode: 'cors',
			method: 'OPTIONS',
			preflight: true,
		},
	);
	const pfNames = preflightHeaders.map(([k]) => k);
	assert.ok(
		pfNames.indexOf('Sec-Fetch-Mode') < pfNames.indexOf('Sec-Fetch-Site'),
	);
	assert.ok(!pfNames.includes('Cache-Control'));
	assert.equal(pfNames.at(-1), 'X-Custom-Foo');
	assert.ok(pfNames.includes('priority'));

	// Navigation POST adds Cache-Control: max-age=0 and keeps sec-ch-* lowercase
	const navHeaders = chromeOrderedHeaders(
		new Headers({
			'sec-ch-ua': '"Chromium";v="152"',
			'user-agent': 'UA',
			accept: 'text/html',
			'sec-fetch-dest': 'document',
			'sec-fetch-mode': 'navigate',
			'sec-fetch-site': 'none',
			'x-extra-nav': '1',
		}),
		{
			navigation: true,
			destination: 'document',
			mode: 'navigate',
			method: 'POST',
		},
	);
	const navMap = new Map(navHeaders);
	assert.equal(navMap.get('Cache-Control'), 'max-age=0');
	assert.equal(navMap.get('priority'), 'u=0, i');
	assert.equal(navMap.get('Accept-Encoding'), CHROME_ACCEPT_ENCODING);
	assert.equal(navMap.get('sec-ch-ua'), '"Chromium";v="152"');
	const navNames = navHeaders.map(([k]) => k);
	assert.ok(navNames.indexOf('Cache-Control') < navNames.indexOf('sec-ch-ua'));
	assert.ok(
		navNames.indexOf('X-Extra-Nav') < navNames.indexOf('Sec-Fetch-Site'),
	);

	// Subresource reload adds Cache-Control: no-cache + Pragma: no-cache
	const reloadHeaders = chromeOrderedHeaders(
		new Headers({
			'user-agent': 'UA',
			accept: '*/*',
			origin: 'https://a.example',
			'sec-fetch-mode': 'cors',
			'sec-fetch-dest': 'empty',
		}),
		{
			navigation: false,
			destination: 'empty',
			mode: 'cors',
			method: 'GET',
			cache: 'reload',
		},
	);
	const reloadMap = new Map(reloadHeaders);
	assert.equal(reloadMap.get('Cache-Control'), 'no-cache');
	assert.equal(reloadMap.get('Pragma'), 'no-cache');
	const reloadNames = reloadHeaders.map(([k]) => k);
	assert.ok(reloadNames.indexOf('Accept') < reloadNames.indexOf('Origin'));
	assert.ok(
		reloadNames.indexOf('Origin') < reloadNames.indexOf('Sec-Fetch-Mode'),
	);
});
