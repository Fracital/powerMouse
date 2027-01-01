import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export { serveBlocker, RemoteBlocker } from './src/server/remoteBlocker.ts';
		export { serveExtensions, RemoteExtensions } from './src/server/remoteExtensions.ts';
	`;
	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-remote-blocker-ext.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('remoteBlocker: serveBlocker/RemoteBlocker RPC, decide cache, cosmetic scriptlet memo, and classIds', async () => {
	const { serveBlocker, RemoteBlocker } = await loadModules();
	const { port1, port2 } = new MessageChannel();

	let decideCalls = 0;
	let rewriteCalls = 0;
	const engine = {
		ready: true,
		sdkShimsEnabled: true,
		replaceOptions: { mode: 'replace', maxSlots: 4 },
		async settled() {
			return true;
		},
		decide(req) {
			decideCalls++;
			return { block: req.url.includes('ads'), kind: 'script' };
		},
		socket(url, _src, type, firstParty) {
			return url.startsWith('wss://') && type === 'webtransport' && !firstParty;
		},
		cosmeticResources() {
			return {
				hide_selectors: ['.ad'],
				procedural_actions: [],
				exceptions: [],
				injected_script: 'console.log(1);',
				generichide: false,
			};
		},
		documentCsp(url) {
			return url.includes('strict') ? "default-src 'none'" : null;
		},
		classIds(classes) {
			return classes.filter((c) => c === 'ad');
		},
	};

	serveBlocker(port1, () => engine);
	const remote = new RemoteBlocker();
	remote.bind(port2);

	try {
		assert.equal(await remote.settled(), true);
		assert.equal(remote.ready, true);
		assert.equal(remote.sdkShimsEnabled, true);

		const req = {
			url: 'https://ads.example/a.js',
			source: 'https://site.example/',
			destination: 'script',
			method: 'GET',
			navigation: false,
			topLevel: false,
			ping: false,
			firstParty: false,
		};
		assert.deepEqual(await remote.decide(req), { block: true, kind: 'script' });
		assert.deepEqual(await remote.decide(req), { block: true, kind: 'script' });
		// Second decide hits #decideCache
		assert.equal(decideCalls, 1);

		assert.equal(
			await remote.socket(
				'wss://tracker.example/',
				'https://site.example/',
				'webtransport',
				false,
			),
			true,
		);
		assert.equal(
			await remote.socket(
				'wss://tracker.example/',
				'https://site.example/',
				'webtransport',
				true,
			),
			false,
		);

		const rewrite = (src) => {
			rewriteCalls++;
			return `/*rw*/${src}`;
		};
		const c1 = await remote.cosmetic('https://site.example/', rewrite);
		const c2 = await remote.cosmetic('https://site.example/', rewrite);
		assert.ok(c1 && c2);
		assert.equal(rewriteCalls, 1);
		assert.ok(c1.script.startsWith('/*rw*/'));
		assert.equal(c1.mode, 'replace');
		assert.equal(c1.maxSlots, 4);

		assert.equal(
			await remote.documentCsp('https://strict.example/', null),
			"default-src 'none'",
		);
		assert.equal(
			await remote.documentCsp('https://plain.example/', null),
			null,
		);
		assert.deepEqual(await remote.classIds(['ad', 'content'], [], []), ['ad']);
	} finally {
		port1.close();
		port2.close();
	}
});

test('remoteExtensions: serveExtensions/RemoteExtensions shell, script, api POST-only, 204 null body, and 503 fallback', async () => {
	const { serveExtensions, RemoteExtensions } = await loadModules();
	const { port1, port2 } = new MessageChannel();

	let changeListener;
	let hasAny = true;
	const serve = async () => ({
		any: () => hasAny,
		async ready() {},
		onChange(fn) {
			changeListener = fn;
			return () => {
				changeListener = undefined;
			};
		},
		async shell(_doc, runtime, _access) {
			return { json: JSON.stringify({ runtime }), routes: ['/ext/a.js'] };
		},
		async script(url, origin) {
			return {
				status: 200,
				type: 'text/javascript',
				cache: 'max-age=60',
				body: `// ${url} ${origin}`,
			};
		},
		async api(body, client) {
			if (body === '204') {
				return { status: 204, type: 'application/json', cache: null, body: '' };
			}
			if (body === 'bad') return null;
			return {
				status: 200,
				type: 'application/json',
				cache: null,
				body: JSON.stringify({ client, body }),
			};
		},
	});

	serveExtensions(port1, serve);
	const remote = new RemoteExtensions();
	remote.bind(port2);

	try {
		// script round-trip
		const scriptRes = await remote.script(
			new Request('https://host/extcs/a.js'),
			'https://site.example',
		);
		assert.equal(scriptRes.status, 200);
		assert.equal(scriptRes.headers.get('cache-control'), 'max-age=60');
		assert.equal(
			await scriptRes.text(),
			'// https://host/extcs/a.js https://site.example',
		);

		// api rejects non-POST with 405
		const getRes = await remote.api(
			new Request('https://host/extapi', { method: 'GET' }),
			'c1',
		);
		assert.equal(getRes.status, 405);

		// api 200, 204 null body, and invalid reply 503
		const okRes = await remote.api(
			new Request('https://host/extapi', { method: 'POST', body: 'hi' }),
			'c1',
		);
		assert.equal(okRes.status, 200);
		assert.deepEqual(await okRes.json(), { client: 'c1', body: 'hi' });

		const emptyRes = await remote.api(
			new Request('https://host/extapi', { method: 'POST', body: '204' }),
			'c1',
		);
		assert.equal(emptyRes.status, 204);
		assert.equal(emptyRes.body, null);

		const badRes = await remote.api(
			new Request('https://host/extapi', { method: 'POST', body: 'bad' }),
			'c1',
		);
		assert.equal(badRes.status, 503);

		// shell returns ExtensionShell while any === true
		const sh = await remote.shell(
			{ url: 'https://site.example/' },
			'rt',
			'acc',
		);
		assert.ok(sh);

		// onChange notifies remote when no extensions are installed
		hasAny = false;
		changeListener?.();
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(remote.any, false);
		assert.equal(
			await remote.shell({ url: 'https://site.example/' }, 'rt', 'acc'),
			null,
		);
	} finally {
		port1.close();
		port2.close();
	}
});
