import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadModules() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-siteevents-directcache-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const unrouteStub = join(dir, 'unroute.mjs');
		const deferredStub = join(dir, 'deferred.mjs');
		const swStub = join(dir, 'siteWindows.mjs');
		writeFileSync(
			unrouteStub,
			`
export function routedPrefix() { return 'https://slot-a.example/stomp/id/'; }
export function unrouteURL(_c, v) { return v; }
`,
		);
		writeFileSync(
			deferredStub,
			`export function deferred() { return () => true; }\n`,
		);
		writeFileSync(
			swStub,
			`
export function siteWindows() {
	return {
		framedOf: () => null,
		nativeParentOf: (w) => w.parent,
	};
}
`,
		);
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`
export { onOwnSlot, receiveAcross } from ${JSON.stringify(join(rootDir, 'src/inject/dom/siteEvents.ts'))};
export { DirectCache } from ${JSON.stringify(join(rootDir, 'src/direct/cache.ts'))};
`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
			plugins: [
				{
					name: 'stubs',
					setup(build) {
						build.onResolve({ filter: /modules\/Unroute$/ }, () => ({
							path: unrouteStub,
						}));
						build.onResolve({ filter: /\.\/deferred$/ }, () => ({
							path: deferredStub,
						}));
						build.onResolve({ filter: /\.\/siteWindows$/ }, () => ({
							path: swStub,
						}));
					},
				},
			],
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('siteEvents onOwnSlot rewrites sibling slot origins and receiveAcross validates ancestry', async () => {
	const { onOwnSlot, receiveAcross } = await loadModules();

	const accepted = [];
	const rootWin = { name: 'root' };
	rootWin.parent = rootWin;
	const childWin = { parent: rootWin };
	const grandchildWin = { parent: childWin };
	const strangerWin = { name: 'stranger' };
	strangerWin.parent = strangerWin;

	const pool = [];
	pool[7] = (req) => accepted.push(req);
	const client = {
		global: rootWin,
		pool,
		sites: {
			hub: 'https://hub.example',
			origins: ['https://slot-a.example', 'https://slot-b.example'],
		},
	};

	assert.deepEqual(onOwnSlot(client, 'relative/path'), {
		value: 'relative/path',
		slot: false,
	});
	assert.deepEqual(onOwnSlot(client, 'https://slot-a.example/stomp/x'), {
		value: 'https://slot-a.example/stomp/x',
		slot: true,
	});
	assert.deepEqual(onOwnSlot(client, 'https://hub.example/page'), {
		value: 'https://hub.example/page',
		slot: true,
	});
	assert.deepEqual(onOwnSlot(client, 'https://slot-b.example/stomp/y?a=1'), {
		value: 'https://slot-a.example/stomp/y?a=1',
		slot: true,
	});
	assert.deepEqual(onOwnSlot(client, 'https://external.example/z'), {
		value: 'https://external.example/z',
		slot: false,
	});

	receiveAcross(client, grandchildWin, { kind: 'nav', url: 'https://a.test/' });
	receiveAcross(client, strangerWin, {
		kind: 'nav',
		url: 'https://evil.test/',
	});
	assert.deepEqual(accepted, [{ kind: 'nav', url: 'https://a.test/' }]);
});

test('DirectCache enforces LRU budget, addBytes accounting, TTL expiry, and size guards', async () => {
	const { DirectCache } = await loadModules();
	const cache = new DirectCache(100, 60_000);

	const make = (url, size) => ({
		url,
		status: 200,
		statusText: 'OK',
		contentType: 'text/javascript',
		headers: {},
		bytes: new Uint8Array(Math.max(0, size)),
		size,
		expiresAt: 0,
	});

	// rejected invalid size / > maxBytes/2 / non-positive TTL
	cache.set('too-big', make('too-big', 51));
	assert.equal(cache.get('too-big'), undefined);
	cache.set('neg', make('neg', -1));
	assert.equal(cache.get('neg'), undefined);
	cache.set('zero-ttl', make('zero-ttl', 10), 0);
	assert.equal(cache.get('zero-ttl'), undefined);

	// LRU eviction: insert a(40), b(40), touch a, insert c(40) -> evicts b
	cache.set('a', make('a', 40));
	cache.set('b', make('b', 40));
	assert.equal(cache.get('a')?.url, 'a');
	cache.set('c', make('c', 40));
	assert.equal(cache.get('b'), undefined);
	assert.equal(cache.get('a')?.url, 'a');
	assert.equal(cache.get('c')?.url, 'c');

	// addBytes triggers eviction when growing existing entry past budget
	cache.addBytes('c', 30);
	assert.equal(cache.get('a'), undefined);
	assert.equal(cache.get('c')?.size, 70);
});
