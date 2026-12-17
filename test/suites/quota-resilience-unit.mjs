// Regression tests for storage & cache quota resilience (host localStorage
// omnibox history, storeDB quota reclaim, HttpCache & RewriteCache LRU
// eviction under QuotaExceededError, and VirtualStorage large writes).
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { done, ok, OUT } from '../lib.mjs';

let esbuild;
try {
	esbuild = await import('esbuild');
} catch {
	console.log('SKIP quota-resilience-unit: esbuild is not installed');
	process.exit(0);
}

const root = fileURLToPath(new URL('../../', import.meta.url));
mkdirSync(OUT, { recursive: true });
const entry = `${OUT}quota-resilience-unit-entry.mjs`;
writeFileSync(
	entry,
	`export { visitHistory } from ${JSON.stringify(`${root}src/omnibox/history.ts`)};
export { isQuotaExceededError, registerQuotaReclaimer, reclaimStorageQuota } from ${JSON.stringify(`${root}src/storeDB.ts`)};
export { HttpCache } from ${JSON.stringify(`${root}src/server/cache.ts`)};
export { RewriteCache } from ${JSON.stringify(`${root}src/server/rewriteCache.ts`)};
export { VirtualStorage } from ${JSON.stringify(`${root}src/realm/environment.ts`)};
`,
);

const bundle = `${OUT}quota-resilience-unit.mjs`;
await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	platform: 'node',
	format: 'esm',
	outfile: bundle,
	logLevel: 'silent',
});
const M = await import(`${bundle}?${Date.now()}`);

function makeQuotaError(msg = 'QuotaExceededError') {
	const err = new Error(msg);
	err.name = 'QuotaExceededError';
	return err;
}

// ---- 1. isQuotaExceededError & reclaimStorageQuota --------------------------
ok(
	'isQuotaExceededError detects DOMException name and legacy codes',
	M.isQuotaExceededError(makeQuotaError()) &&
		M.isQuotaExceededError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' }) &&
		M.isQuotaExceededError({ code: 22 }) &&
		M.isQuotaExceededError({ code: 1014 }) &&
		!M.isQuotaExceededError(new Error('other')) &&
		!M.isQuotaExceededError(null),
);

{
	let calls = 0;
	const unregister = M.registerQuotaReclaimer(async () => {
		calls++;
		await new Promise((r) => setTimeout(r, 10));
	});
	const [r1, r2] = await Promise.all([
		M.reclaimStorageQuota(),
		M.reclaimStorageQuota(),
	]);
	unregister();
	ok(
		'reclaimStorageQuota invokes registered reclaimers and coalesces concurrent calls',
		r1 === true && r2 === true && calls === 1,
		`r1=${r1} r2=${r2} calls=${calls}`,
	);
}

// ---- 2. visitHistory LRU eviction & icon capping under QuotaExceededError ---
{
	const backing = new Map();
	const LIMIT = 550;
	const tightStore = {
		getItem: (k) => backing.get(k) ?? null,
		setItem(k, v) {
			if (String(v).length > LIMIT) throw makeQuotaError();
			backing.set(k, String(v));
		},
		removeItem: (k) => backing.delete(k),
	};

	const hist = M.visitHistory({ store: tightStore, maxIconLength: 64 });
	const hugeIcon = `data:image/png;base64,${'A'.repeat(200)}`;
	hist.record('tab1', {
		url: 'https://www.google.com/',
		title: 'Google',
		icon: hugeIcon,
	});
	const first = hist.visits()[0];
	ok(
		'visitHistory drops oversized data: icons before persisting',
		first?.url === 'https://www.google.com/' && first?.icon === undefined,
		JSON.stringify(first),
	);

	// Push many visits past tightStore's LIMIT; LRU eviction should keep the
	// newest Google visit persisted without throwing.
	for (let i = 0; i < 12; i++) {
		hist.record(`tab-${i}`, {
			url: `https://example.com/page-${i}`,
			title: `Page ${i}`,
			icon: 'data:image/png;base64,AAAA',
		});
	}
	hist.record('tab-google', {
		url: 'https://www.google.com/search?q=stomp',
		title: 'stomp - Google Search',
	});
	const storedRaw = backing.get('omnibox:visits') ?? '';
	const saved = hist.visits();
	ok(
		'visitHistory LRU-evicts oldest visits on QuotaExceededError and keeps newest Google visit',
		storedRaw.length > 0 &&
			storedRaw.length <= LIMIT &&
			saved.length > 0 &&
			saved[0].url === 'https://www.google.com/search?q=stomp',
		`len=${storedRaw.length} count=${saved.length} top=${saved[0]?.url}`,
	);
}

{
	const alwaysFullStore = {
		getItem: () => null,
		setItem() {
			throw makeQuotaError();
		},
		removeItem() {},
	};
	const hist = M.visitHistory({ store: alwaysFullStore });
	let threw = false;
	try {
		hist.record('t1', { url: 'https://www.google.com/', title: 'Google' });
	} catch {
		threw = true;
	}
	ok(
		'visitHistory never throws when localStorage is completely full',
		!threw && hist.visits().length === 1,
	);
}

// ---- 3. RewriteCache & HttpCache eviction under QuotaExceededError ----------
{
	const entries = new Map();
	const maxEntries = 3;
	const fakeCache = {
		async keys() {
			return [...entries.keys()].map((url) => new Request(url));
		},
		async match(req) {
			const url = typeof req === 'string' ? req : req.url;
			const resp = entries.get(url);
			return resp ? resp.clone() : undefined;
		},
		async put(req, resp) {
			const url = typeof req === 'string' ? req : req.url;
			if (!entries.has(url) && entries.size >= maxEntries) {
				throw makeQuotaError();
			}
			entries.set(url, resp.clone());
		},
		async delete(req) {
			const url = typeof req === 'string' ? req : req.url;
			return entries.delete(url);
		},
	};
	const origCaches = globalThis.caches;
	globalThis.caches = {
		open: async () => fakeCache,
		delete: async () => {
			entries.clear();
			return true;
		},
	};

	try {
		const rc = new M.RewriteCache();
		await rc.put('k1', 'console.log(1)');
		await rc.put('k2', 'console.log(2)');
		await rc.put('k3', 'console.log(3)');
		const before = entries.size;
		// 4th put hits QuotaExceededError -> should evict half without throwing
		await rc.put('k4', 'console.log(4)');
		const after = entries.size;
		ok(
			'RewriteCache evicts old entries on QuotaExceededError instead of staying full',
			before === 3 && after < before,
			`before=${before} after=${after}`,
		);

		entries.clear();
		const hc = new M.HttpCache();
		const mkResp = (body) =>
			new Response(body, {
				status: 200,
				headers: {
					'content-type': 'text/plain',
					'cache-control': 'max-age=60',
				},
			});
		const headers = new Headers();
		await hc.put('https://a.test/1', headers, mkResp('one'), new Blob(['one']));
		await hc.put('https://a.test/2', headers, mkResp('two'), new Blob(['two']));
		await hc.put(
			'https://a.test/3',
			headers,
			mkResp('three'),
			new Blob(['three']),
		);
		// 4th put hits QuotaExceededError -> evicts oldest half and retries Blob put
		await hc.put(
			'https://a.test/4',
			headers,
			mkResp('four'),
			new Blob(['four']),
		);
		ok(
			'HttpCache evicts oldest entries on QuotaExceededError and stores new Blob entry',
			entries.has('https://a.test/4') && entries.size <= maxEntries,
			`keys=${[...entries.keys()].join(',')}`,
		);
	} finally {
		globalThis.caches = origCaches;
	}
}

// ---- 4. VirtualStorage handles large Google-like payloads -------------------
{
	const vs = new M.VirtualStorage();
	const big = 'x'.repeat(6 * 1024 * 1024);
	let threw = false;
	try {
		vs.setItem('google:large-state', big);
	} catch {
		threw = true;
	}
	ok(
		'VirtualStorage accepts large payloads (> 5 MiB) without throwing QuotaExceededError',
		!threw && vs.getItem('google:large-state')?.length === big.length,
	);
}

done();
