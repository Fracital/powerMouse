import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';

const root = new URL('../..', import.meta.url).pathname;

function loadAppWorker({ fetchImpl, cachesMap = new Map() } = {}) {
	const listeners = new Map();
	const addedRoutes = [];
	const deletedCaches = [];
	let preloadDisabled = false;
	let preloadEnabled = false;
	let skipWaitingCalled = false;
	let claimCalled = false;

	const caches = {
		async open(name) {
			if (!cachesMap.has(name)) cachesMap.set(name, new Map());
			const store = cachesMap.get(name);
			return {
				async add(url) {
					store.set(url, { url });
				},
				async match(url) {
					return store.get(url);
				},
			};
		},
		async keys() {
			return [...cachesMap.keys()];
		},
		async delete(name) {
			deletedCaches.push(name);
			return cachesMap.delete(name);
		},
		async match(url) {
			for (const store of cachesMap.values()) {
				if (store.has(url)) return store.get(url);
			}
			return undefined;
		},
	};

	const self = {
		location: { origin: 'https://stomp.fracit.al' },
		addEventListener(type, fn) {
			listeners.set(type, fn);
		},
		skipWaiting() {
			skipWaitingCalled = true;
		},
		registration: {
			navigationPreload: {
				async enable() {
					preloadEnabled = true;
				},
				async disable() {
					preloadDisabled = true;
				},
			},
		},
		clients: {
			async claim() {
				claimCalled = true;
			},
		},
	};

	class MockURLPattern {
		constructor(init) {
			this.pathname = init.pathname;
		}
	}

	const fetchCalls = [];
	const mockFetch = async (req, opts) => {
		fetchCalls.push({ url: typeof req === 'string' ? req : req.url, opts });
		if (fetchImpl) return fetchImpl(req, opts);
		return new Response('ok', { status: 200 });
	};

	const code = readFileSync(join(root, 'demo/public/app-worker.js'), 'utf8');
	vm.runInNewContext(code, {
		self,
		caches,
		fetch: mockFetch,
		URL,
		URLPattern: MockURLPattern,
		Response,
		btoa,
		Uint8Array,
		String,
		Promise,
		Set,
	});

	return {
		listeners,
		addedRoutes,
		deletedCaches,
		fetchCalls,
		cachesMap,
		get preloadDisabled() {
			return preloadDisabled;
		},
		get preloadEnabled() {
			return preloadEnabled;
		},
		get skipWaitingCalled() {
			return skipWaitingCalled;
		},
		get claimCalled() {
			return claimCalled;
		},
		async dispatchInstall() {
			const waits = [];
			listeners.get('install')({
				addRoutes(routes) {
					addedRoutes.push(...routes);
					return Promise.resolve();
				},
				waitUntil(p) {
					waits.push(p);
				},
			});
			await Promise.all(waits);
		},
		async dispatchActivate() {
			const waits = [];
			listeners.get('activate')({
				waitUntil(p) {
					waits.push(p);
				},
			});
			await Promise.all(waits);
		},
		async dispatchFetch(url, { mode = 'cors' } = {}) {
			let responded = null;
			listeners.get('fetch')({
				request: { url, mode },
				respondWith(p) {
					responded = p;
				},
			});
			return responded ? await responded : null;
		},
	};
}

function extractSkewGuardScript() {
	const html = readFileSync(join(root, 'demo/public/index.html'), 'utf8');
	const match = html.match(
		/<script>\s*(\/\/ Guard against build-skew crashes[\s\S]*?)<\/script>/,
	);
	assert.ok(match, 'index.html must contain the build-skew guard script');
	return match[1];
}

function runSkewGuard({
	metaBuild = '',
	configBuild = '',
	initialStorage = {},
	href = 'https://stomp.fracit.al/',
	now = 1_000_000,
} = {}) {
	const code = extractSkewGuardScript();
	const storage = new Map(Object.entries(initialStorage));
	const listeners = new Map();
	const replacedUrls = [];
	const warnings = [];

	class MockDate {
		static now() {
			return now;
		}
	}

	const sandbox = {
		URL,
		Date: MockDate,
		Number,
		String,
		location: {
			href,
			replace(url) {
				replacedUrls.push(url);
			},
		},
		sessionStorage: {
			getItem(key) {
				return storage.has(key) ? storage.get(key) : null;
			},
			setItem(key, val) {
				storage.set(key, val);
			},
			removeItem(key) {
				storage.delete(key);
			},
		},
		document: {
			querySelector(sel) {
				if (sel === 'meta[name="shell-build"]' && metaBuild) {
					return { content: metaBuild };
				}
				return null;
			},
		},
		window: {
			STOMP_CONFIG: configBuild ? { shellBuild: configBuild } : undefined,
		},
		console: {
			warn(msg) {
				warnings.push(msg);
			},
		},
		addEventListener(type, fn) {
			listeners.set(type, fn);
		},
	};

	vm.runInNewContext(code, sandbox);

	return {
		storage,
		replacedUrls,
		warnings,
		emitError(message) {
			let prevented = false;
			listeners.get('error')?.({
				message,
				preventDefault() {
					prevented = true;
				},
			});
			return prevented;
		},
		emitLoad(atNow) {
			if (atNow !== undefined) now = atNow;
			listeners.get('load')?.();
		},
	};
}

describe('wave14: controller build-skew protections', () => {
	it('app-worker cleans legacy/old shell caches on activate and disables navigation preload', async () => {
		const cachesMap = new Map([
			['pm-app-shell', new Map()],
			['pm-app-shell-v1', new Map()],
			['pm-app-shell-v2', new Map()],
			['unrelated-cache', new Map()],
		]);
		const sw = loadAppWorker({ cachesMap });
		await sw.dispatchInstall();
		assert.equal(sw.skipWaitingCalled, true);

		// Core shell scripts must route to fetch-event ahead of generic network bypass
		const fetchEventPaths = sw.addedRoutes
			.filter((r) => r.source === 'fetch-event')
			.map((r) => r.condition.urlPattern.pathname);
		for (const required of [
			'/config.js',
			'/pm/main.js',
			'/runtime/Controller.js',
			'/runtime/SearchBuilder.js',
			'/runtime/omnibox.js',
		]) {
			assert.ok(
				fetchEventPaths.includes(required),
				`missing fetch-event route for ${required}`,
			);
		}

		await sw.dispatchActivate();
		assert.equal(sw.preloadDisabled, true);
		assert.equal(sw.preloadEnabled, false);
		assert.equal(sw.claimCalled, true);
		assert.ok(sw.deletedCaches.includes('pm-app-shell'));
		assert.ok(sw.deletedCaches.includes('pm-app-shell-v1'));
		assert.ok(sw.deletedCaches.includes('pm-app-shell-v2'));
		assert.equal(sw.cachesMap.has('unrelated-cache'), true);
		assert.equal(sw.cachesMap.has('pm-app-shell-v3'), true);
	});

	it('app-worker fetches root navigations and shell scripts with cache: no-store', async () => {
		const sw = loadAppWorker();
		for (const navUrl of [
			'https://stomp.fracit.al/',
			'https://stomp.fracit.al/index.html',
		]) {
			const res = await sw.dispatchFetch(navUrl, { mode: 'navigate' });
			assert.ok(res);
			assert.equal(res.status, 200);
		}
		for (const scriptUrl of [
			'https://stomp.fracit.al/config.js?aaa111bbb222',
			'https://stomp.fracit.al/pm/main.js?aaa111bbb222',
			'https://stomp.fracit.al/runtime/Controller.js?aaa111bbb222',
			'https://stomp.fracit.al/runtime/SearchBuilder.js?aaa111bbb222',
			'https://stomp.fracit.al/runtime/omnibox.js?aaa111bbb222',
		]) {
			const res = await sw.dispatchFetch(scriptUrl, { mode: 'no-cors' });
			assert.ok(res);
			assert.equal(res.status, 200);
		}
		assert.equal(sw.fetchCalls.length, 7);
		for (const call of sw.fetchCalls) {
			assert.equal(
				call.opts?.cache,
				'no-store',
				`expected no-store for ${call.url}`,
			);
		}

		// Non-shell assets and proxied subpaths pass through untouched
		assert.equal(
			await sw.dispatchFetch('https://stomp.fracit.al/pm/icons/app-192.png'),
			null,
		);
		assert.equal(
			await sw.dispatchFetch('https://stomp.fracit.al/runtime/k7qx2m/foo'),
			null,
		);
	});

	it('app-worker falls back to offline page when root navigation fails', async () => {
		const sw = loadAppWorker({
			fetchImpl: async () => {
				throw new TypeError('Failed to fetch');
			},
		});
		const res = await sw.dispatchFetch('https://stomp.fracit.al/', {
			mode: 'navigate',
		});
		assert.ok(res);
		assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
		const text = await res.text();
		assert.match(text, /powerMouse is offline/);
	});

	it('build-demo-site stamps all core shell assets with one shared shellBuildStamp and meta tag', () => {
		const script = readFileSync(
			join(root, 'scripts/build-demo-site.mjs'),
			'utf8',
		);
		for (const asset of [
			'runtime/Controller.js',
			'runtime/SearchBuilder.js',
			'runtime/omnibox.js',
			'pm/main.js',
		]) {
			assert.ok(
				script.includes(`'${asset}'`),
				`build-demo-site.mjs should include ${asset} in shellAssets`,
			);
		}
		assert.match(script, /shellBuild:\s*shellBuildStamp/);
		assert.match(
			script,
			/<meta name="shell-build" content="\$\{shellBuildStamp\}">/,
		);
		assert.match(
			script,
			/urlPath === '\/config\.js' \|\| \/\\\.\(\?:js\|mjs\|css\)\$\/\.test\(urlPath\)/,
		);
	});

	it('index.html skew guard reloads once on meta/config mismatch and refuses to loop', () => {
		const mismatch = runSkewGuard({
			metaBuild: 'aaaa1111bbbb',
			configBuild: 'cccc2222dddd',
		});
		assert.equal(mismatch.replacedUrls.length, 1);
		assert.match(mismatch.replacedUrls[0], /_cb=/);
		assert.ok(mismatch.storage.has('pm:controller-skew-reload'));

		// Second attempt with sessionStorage guard set must NOT reload
		const guarded = runSkewGuard({
			metaBuild: 'aaaa1111bbbb',
			configBuild: 'cccc2222dddd',
			initialStorage: { 'pm:controller-skew-reload': '999999' },
		});
		assert.equal(guarded.replacedUrls.length, 0);

		// Matching build stamps must NOT reload
		const matching = runSkewGuard({
			metaBuild: 'aaaa1111bbbb',
			configBuild: 'aaaa1111bbbb',
		});
		assert.equal(matching.replacedUrls.length, 0);
	});

	it('index.html skew guard reloads once on QzqahController/RnllqController ReferenceError', () => {
		const run = runSkewGuard();
		const prevented = run.emitError(
			'ReferenceError: QzqahController is not defined',
		);
		assert.equal(prevented, true);
		assert.equal(run.replacedUrls.length, 1);
		assert.match(run.replacedUrls[0], /_cb=/);

		// Unrelated errors must not reload
		const unrelated = runSkewGuard();
		assert.equal(
			unrelated.emitError('ReferenceError: somethingElse is not defined'),
			false,
		);
		assert.equal(unrelated.replacedUrls.length, 0);

		// Persistent error after guard is set must not loop
		const guarded = runSkewGuard({
			initialStorage: { 'pm:controller-skew-reload': '999999' },
		});
		assert.equal(
			guarded.emitError('ReferenceError: RnllqController is not defined'),
			false,
		);
		assert.equal(guarded.replacedUrls.length, 0);

		// Guard clears after a clean load > 5s later so future deploys recover
		const clean = runSkewGuard({
			initialStorage: { 'pm:controller-skew-reload': '1000' },
			now: 10_000,
		});
		clean.emitLoad(10_000);
		assert.equal(clean.storage.has('pm:controller-skew-reload'), false);
	});
});
