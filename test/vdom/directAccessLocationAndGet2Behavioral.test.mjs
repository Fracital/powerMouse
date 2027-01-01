import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadDirectAccess() {
	const outDir = join(
		tmpdir(),
		`stomp-direct-access-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'access.mjs');
	await esbuild.build({
		entryPoints: ['src/direct/access.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeCtx() {
	const navCalls = [];
	const events = [];
	const topWin = { parent: null };
	topWin.parent = topWin;
	const nativeLoc = { href: 'http://proxy.local/shell' };
	const nativeDoc = {};
	const win = {
		location: nativeLoc,
		document: nativeDoc,
		top: topWin,
		parent: topWin,
		HashChangeEvent: class HashChangeEvent {
			constructor(type, init) {
				this.type = type;
				this.oldURL = init.oldURL;
				this.newURL = init.newURL;
			}
		},
		dispatchEvent: (ev) => events.push(ev),
	};
	const rawEval = () => 'eval-result';
	const windowLocations = new WeakMap();
	const windowEvals = new WeakMap();
	const ctx = {
		win,
		virtualUrl: new URL('https://example.com:8443/path/page?q=1#frag'),
		topWin,
		rawEval,
		rewriteScript: (code) => code,
		navigate: (url, replace = false) => navCalls.push({ url, replace }),
		importDynamic: async () => ({}),
		apiName: '$direct',
		windowLocations,
		windowEvals,
	};
	return { ctx, navCalls, events };
}

test('createVirtualLocation exposes URL getters, toString/valueOf, pathname setter, assign, and replace (E906)', async () => {
	const { mod, cleanup } = await loadDirectAccess();
	try {
		const { ctx, navCalls, events } = makeCtx();
		const vLoc = mod.createVirtualLocation(ctx);

		assert.equal(vLoc.href, 'https://example.com:8443/path/page?q=1#frag');
		assert.equal(vLoc.origin, 'https://example.com:8443');
		assert.equal(vLoc.protocol, 'https:');
		assert.equal(vLoc.host, 'example.com:8443');
		assert.equal(vLoc.hostname, 'example.com');
		assert.equal(vLoc.port, '8443');
		assert.equal(vLoc.pathname, '/path/page');
		assert.equal(vLoc.search, '?q=1');
		assert.equal(vLoc.hash, '#frag');
		assert.equal(
			vLoc.toString(),
			'https://example.com:8443/path/page?q=1#frag',
		);
		assert.equal(vLoc.valueOf(), vLoc);

		vLoc.pathname = '/other';
		vLoc.assign('https://example.com:8443/assigned');
		vLoc.replace('https://example.com:8443/replaced');
		vLoc.reload();

		assert.deepEqual(navCalls, [
			{ url: 'https://example.com:8443/other?q=1#frag', replace: false },
			{ url: 'https://example.com:8443/assigned', replace: false },
			{ url: 'https://example.com:8443/replaced', replace: true },
			{ url: 'https://example.com:8443/path/page?q=1#frag', replace: true },
		]);

		vLoc.hash = '#next';
		assert.equal(events.length, 1);
		assert.equal(events[0].type, 'hashchange');
		assert.equal(
			events[0].oldURL,
			'https://example.com:8443/path/page?q=1#frag',
		);
		assert.equal(
			events[0].newURL,
			'https://example.com:8443/path/page?q=1#next',
		);
	} finally {
		cleanup();
	}
});

test('createDirectAccess get2 resolves location, top, plain properties, and optional nil short-circuit (E909)', async () => {
	const { mod, cleanup } = await loadDirectAccess();
	try {
		const { ctx } = makeCtx();
		const vLoc = mod.createVirtualLocation(ctx);
		ctx.windowLocations.set(ctx.win, vLoc);
		const api = mod.createDirectAccess(ctx, vLoc);

		assert.equal(api.get2(ctx.win, 'location'), vLoc);
		assert.equal(api.get2(ctx.win.document, 'location'), vLoc);
		assert.equal(api.get2(ctx.win, 'top'), ctx.topWin);
		assert.equal(api.get2({ a: 42 }, 'a'), 42);
		assert.equal(api.get2(null, 'a', false, true), undefined);
		assert.equal(api.get2(undefined, 'a', true, false), undefined);
		assert.throws(() => api.get2(null, 'a'), TypeError);
	} finally {
		cleanup();
	}
});
