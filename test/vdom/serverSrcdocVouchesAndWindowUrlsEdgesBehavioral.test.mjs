import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export {
			vouch,
			bindCalled,
			claim,
			boundClient,
		} from './src/server/srcdocVouches.ts';
		export {
			addWindowRoutes,
			windowURL,
		} from './src/server/windowURLs.ts';
		export {
			__origins,
			__resetOrigins,
			__setBeforeKnownOrigin,
		} from './__stub_blobOrigins__';
	`;

	const blobStub = `
		export const __origins = new Map();
		let beforeKnown = null;
		export function __resetOrigins() {
			__origins.clear();
			beforeKnown = null;
		}
		export function __setBeforeKnownOrigin(fn) {
			beforeKnown = fn;
		}
		export function recordBlobOrigin(key, origin, clientId, top) {
			__origins.set(key, { origin, clientId, top });
		}
		export async function knownOriginOf(key) {
			if (beforeKnown) {
				const hook = beforeKnown;
				beforeKnown = null;
				hook(key);
			}
			const entry = __origins.get(key);
			if (!entry) return null;
			try {
				return new URL(entry.origin);
			} catch {
				return null;
			}
		}
		export async function knownTopSiteOf(key) {
			const entry = __origins.get(key);
			return entry ? entry.top : null;
		}
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-srcdoc-windowurls.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-blob-origins',
				setup(build) {
					build.onResolve(
						{ filter: /^(\.\/blobOrigins|\.\/__stub_blobOrigins__)$/ },
						() => ({
							path: '__stub_blobOrigins__',
							namespace: 'stub',
						}),
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: blobStub,
						loader: 'js',
					}));
				},
			},
		],
	});

	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

test('srcdocVouches: vouch/claim order, empty claim, bindCalled cap, TTL, pending/unbound eviction, epoch retry', async () => {
	const {
		vouch,
		bindCalled,
		claim,
		boundClient,
		__resetOrigins,
		__setBeforeKnownOrigin,
	} = await loadModules();
	__resetOrigins();

	const realNow = performance.now.bind(performance);
	let fakeNow = 5000;
	performance.now = () => fakeNow;

	try {
		// vouch before claim
		vouch('tok-a', { origin: 'https://a.example', top: 'https://top.example' });
		claim('tok-a', 'client-a');
		const boundA = await boundClient('client-a', false);
		assert.ok(boundA);
		assert.equal(boundA.client.href, 'https://a.example/');
		assert.equal(boundA.top, 'https://top.example');
		assert.equal(boundA.url, undefined);

		// claim before vouch with waiting boundClient
		claim('tok-b', 'client-b');
		const waitingB = boundClient('client-b', true);
		await Promise.resolve();
		vouch('tok-b', { origin: 'https://b.example', top: null });
		const boundB = await waitingB;
		assert.ok(boundB);
		assert.equal(boundB.client.href, 'https://b.example/');
		assert.equal(boundB.top, null);

		// empty claim marks client unbound immediately
		claim('', 'client-unbound');
		assert.equal(await boundClient('client-unbound', true), null);

		// bindCalled sets first-party origin and full URL
		bindCalled(
			'client-called',
			'https://called.example',
			'https://called.example/page',
		);
		const called = await boundClient('client-called', false);
		assert.ok(called);
		assert.equal(called.client.href, 'https://called.example/');
		assert.equal(called.top, null);
		assert.equal(called.url, 'https://called.example/page');

		// calledUrls capped at 512 (oldest evicted)
		for (let i = 0; i < 513; i++) {
			bindCalled(`called-${i}`, 'https://c.example', `https://c.example/${i}`);
		}
		const evictedCalled = await boundClient('called-0', false);
		assert.ok(evictedCalled);
		assert.equal(evictedCalled.url, undefined);
		const keptCalled = await boundClient('called-512', false);
		assert.ok(keptCalled);
		assert.equal(keptCalled.url, 'https://c.example/512');

		// PAIR_MS (10_000) expiration on unpaired vouch and claim
		vouch('tok-exp-v', { origin: 'https://exp.example', top: null });
		fakeNow += 10_001;
		claim('tok-exp-v', 'client-exp-v');
		assert.equal(await boundClient('client-exp-v', false), null);

		claim('tok-exp-c', 'client-exp-c');
		fakeNow += 10_001;
		vouch('tok-exp-c', { origin: 'https://exp2.example', top: null });
		assert.equal(await boundClient('client-exp-c', false), null);

		// MAX_PENDING (512) FIFO eviction for unpaired vouches
		for (let i = 0; i < 513; i++) {
			vouch(`pv-${i}`, { origin: `https://pv${i}.example`, top: null });
		}
		claim('pv-0', 'client-pv-0');
		assert.equal(await boundClient('client-pv-0', false), null);
		claim('pv-512', 'client-pv-512');
		const keptPv = await boundClient('client-pv-512', false);
		assert.ok(keptPv);
		assert.equal(keptPv.client.href, 'https://pv512.example/');

		// MAX_PENDING (512) FIFO eviction for unpaired claimants
		for (let i = 0; i < 513; i++) {
			claim(`pc-${i}`, `client-pc-${i}`);
		}
		vouch('pc-0', { origin: 'https://pc0.example', top: null });
		assert.equal(await boundClient('client-pc-0', false), null);
		vouch('pc-512', { origin: 'https://pc512.example', top: null });
		const keptPc = await boundClient('client-pc-512', false);
		assert.ok(keptPc);
		assert.equal(keptPc.client.href, 'https://pc512.example/');

		// setTimeout-free check: boundClient retries when settleEpoch bumps during knownOriginOf
		__setBeforeKnownOrigin(() => {
			bindCalled(
				'client-race',
				'https://race.example',
				'https://race.example/r',
			);
		});
		const raced = await boundClient('client-race', false);
		assert.ok(raced);
		assert.equal(raced.client.href, 'https://race.example/');
		assert.equal(raced.url, 'https://race.example/r');

		// Invalid origin URL settled during wait returns null
		const waitInvalid = boundClient('client-bad-url', true);
		await Promise.resolve();
		bindCalled('client-bad-url', 'not-a-valid-url');
		assert.equal(await waitInvalid, null);
	} finally {
		performance.now = realNow;
	}
});

test('windowURLs: route registration, scheme skips, reader fallback, cache invalidation, and 2048-entry cap', async () => {
	const { addWindowRoutes, windowURL } = await loadModules();

	// No readers registered yet
	assert.equal(
		windowURL('https://host/stomp/abc/html/https://site.example/'),
		null,
	);
	assert.equal(windowURL(''), null);
	assert.equal(windowURL('about:srcdoc'), null);
	assert.equal(windowURL('blob:https://host/123'), null);

	let calls1 = 0;
	const reader1 = (url) => {
		calls1++;
		if (!url.includes('/d1/')) return undefined;
		if (url.endsWith('/bad')) return 'http://[::1';
		if (url.endsWith('/null')) return null;
		return 'https://one.example/page';
	};
	let calls2 = 0;
	const reader2 = (url) => {
		calls2++;
		if (!url.includes('/d2/')) return undefined;
		return 'https://two.example/doc';
	};

	addWindowRoutes('/d1/', reader1);
	addWindowRoutes('/d2/', reader2);

	// Valid match + caching
	const u1 = 'https://host/d1/ok';
	const r1a = windowURL(u1);
	const r1b = windowURL(u1);
	assert.ok(r1a);
	assert.equal(r1a.href, 'https://one.example/page');
	assert.equal(r1a, r1b);
	assert.equal(calls1, 1);

	// Falls through undefined from reader1 to reader2
	const u2 = 'https://host/d2/ok';
	const r2 = windowURL(u2);
	assert.ok(r2);
	assert.equal(r2.href, 'https://two.example/doc');
	assert.equal(calls2, 1);

	// Invalid URL string and explicit null both resolve to null and are cached
	assert.equal(windowURL('https://host/d1/bad'), null);
	assert.equal(windowURL('https://host/d1/null'), null);
	const beforeCachedNull = calls1;
	assert.equal(windowURL('https://host/d1/null'), null);
	assert.equal(calls1, beforeCachedNull);

	// Re-registering exact same reader function keeps cache
	addWindowRoutes('/d1/', reader1);
	assert.equal(windowURL(u1), r1a);
	assert.equal(calls1, beforeCachedNull);

	// Replacing reader clears seen cache
	const replacement = (url) =>
		url.includes('/d1/') ? 'https://replaced.example/' : undefined;
	addWindowRoutes('/d1/', replacement);
	const r1Replaced = windowURL(u1);
	assert.ok(r1Replaced);
	assert.equal(r1Replaced.href, 'https://replaced.example/');

	// SEEN_LIMIT (2048) evicts oldest cached entry
	let dynamicCalls = 0;
	addWindowRoutes('/lim/', (url) => {
		dynamicCalls++;
		return url.includes('/lim/')
			? `https://lim.example/${url.split('/').pop()}`
			: undefined;
	});
	for (let i = 0; i < 2049; i++) {
		windowURL(`https://host/lim/${i}`);
	}
	assert.equal(dynamicCalls, 2049);
	// Entry 1 is still cached; entry 0 was evicted
	windowURL('https://host/lim/1');
	assert.equal(dynamicCalls, 2049);
	windowURL('https://host/lim/0');
	assert.equal(dynamicCalls, 2050);
});
