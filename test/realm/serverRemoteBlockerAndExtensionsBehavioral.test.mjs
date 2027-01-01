import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

function makePortPair() {
	const make = () => {
		const listeners = new Map();
		const peer = { current: null };
		const queue = [];
		let started = false;
		let closed = false;
		const emit = (type, event) => {
			const list = listeners.get(type);
			if (!list) return;
			for (const entry of [...list]) {
				if (entry.signal?.aborted) continue;
				entry.fn(event);
			}
		};
		return {
			_peer: peer,
			_emit: emit,
			_deliver(data) {
				if (closed) return;
				if (started) emit('message', { data });
				else queue.push(data);
			},
			start() {
				started = true;
				while (queue.length) emit('message', { data: queue.shift() });
			},
			close() {
				if (closed) return;
				closed = true;
				emit('close', {});
			},
			postMessage(data) {
				if (closed) throw new Error('port closed');
				queueMicrotask(() => peer.current?._deliver(data));
			},
			addEventListener(type, fn, opts) {
				let list = listeners.get(type);
				if (!list) listeners.set(type, (list = []));
				list.push({ fn, signal: opts?.signal });
			},
		};
	};
	const a = make();
	const b = make();
	a._peer.current = b;
	b._peer.current = a;
	return [a, b];
}

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('RemoteBlocker + serveBlocker: state, decide cache, socket, cosmetic scriptlet memo, csp, classIds', async () => {
	const { RemoteBlocker, serveBlocker } = await loadBundle(
		`export * from './src/server/remoteBlocker.ts';`,
	);
	let decideCalls = 0;
	let cosmeticCalls = 0;
	const engine = {
		ready: true,
		sdkShimsEnabled: true,
		replaceOptions: { mode: 'replace', maxSlots: 4, lazyMount: true },
		settled: async (build, ms) => build && ms >= 0,
		decide: (req) => {
			decideCalls++;
			return req.url.includes('ads.')
				? { action: 'block', url: req.url }
				: null;
		},
		socket: (url, _src, type, fp) =>
			type === 'webtransport' && !fp && url.includes('track.'),
		cosmeticResources: () => {
			cosmeticCalls++;
			return {
				hide_selectors: ['.ad'],
				procedural_actions: [],
				exceptions: [],
				injected_script: 'console.log("hi");',
				generichide: false,
			};
		},
		documentCsp: (url, top) => (top ? `default-src ${url}` : null),
		classIds: (classes, ids, exc) =>
			[...classes, ...ids].filter((x) => !exc.includes(x)),
	};

	const [slotPort, hubPort] = makePortPair();
	serveBlocker(hubPort, () => engine);
	const remote = new RemoteBlocker();
	assert.equal(remote.ready, false);
	assert.equal(remote.sdkShimsEnabled, false);
	remote.bind(slotPort);

	assert.equal(await remote.settled(true, 100), true);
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
	assert.deepEqual(await remote.decide(req), {
		action: 'block',
		url: req.url,
	});
	// second call hits the local decideCache
	assert.deepEqual(await remote.decide(req), {
		action: 'block',
		url: req.url,
	});
	assert.equal(decideCalls, 1);

	assert.equal(
		await remote.socket(
			'https://track.example/wt',
			'https://site.example/',
			'webtransport',
			false,
		),
		true,
	);
	assert.equal(
		await remote.socket(
			'https://track.example/wt',
			'https://site.example/',
			'webtransport',
			true,
		),
		false,
	);

	let rewrites = 0;
	const rewrite = (s) => {
		rewrites++;
		return `/*rw*/${s}`;
	};
	const c1 = await remote.cosmetic('https://site.example/', rewrite);
	const c2 = await remote.cosmetic('https://site.example/', rewrite);
	assert.equal(cosmeticCalls, 2);
	assert.equal(rewrites, 1);
	assert.deepEqual(c1.hide, ['.ad']);
	assert.equal(c1.mode, 'replace');
	assert.equal(c1.maxSlots, 4);
	assert.equal(c1.script, c2.script);
	assert.match(c1.script, /^\/\*rw\*\/const scriptletGlobals = \{\};/);

	assert.equal(
		await remote.documentCsp('https://site.example/', 'https://top.example/'),
		'default-src https://site.example/',
	);
	assert.equal(await remote.documentCsp('https://site.example/', null), null);
	assert.deepEqual(await remote.classIds(['a', 'b'], ['c'], ['b']), ['a', 'c']);
});

test('RemoteExtensions + serveExtensions: any flag, shell, script, api POST-only, and invalid replies', async () => {
	const { RemoteExtensions, serveExtensions } = await loadBundle(
		`export * from './src/server/remoteExtensions.ts';`,
	);
	let hasAny = true;
	let notify = null;
	const served = {
		any: () => hasAny,
		ready: async () => {},
		onChange: (fn) => {
			notify = fn;
			return () => {
				notify = null;
			};
		},
		shell: async (doc, runtime, access) =>
			doc.url.includes('skip')
				? null
				: {
						json: JSON.stringify({ runtime, access }),
						routes: ['extcs/a.js'],
					},
		script: async (url, origin) => ({
			status: 200,
			type: 'text/javascript',
			cache: 'private, max-age=60',
			body: `// ${url} ${origin}`,
		}),
		api: async (body, client) => ({
			status: 204,
			type: 'application/json',
			cache: null,
			body: `${body}:${client}`,
		}),
	};

	const [slotPort, hubPort] = makePortPair();
	serveExtensions(hubPort, async () => served);
	const remote = new RemoteExtensions();
	// before hub replies, any defaults to true so documents do not skip lookup
	assert.equal(remote.any, true);
	remote.bind(slotPort);

	// api refuses non-POST immediately without calling hub
	const getRes = await remote.api(
		new Request('https://host.example/extapi'),
		'c1',
	);
	assert.equal(getRes.status, 405);

	// script forwards url + origin and preserves headers
	const scriptRes = await remote.script(
		new Request('https://host.example/extcs/a.js'),
		'https://site.example',
	);
	assert.equal(scriptRes.status, 200);
	assert.equal(scriptRes.headers.get('content-type'), 'text/javascript');
	assert.equal(scriptRes.headers.get('cache-control'), 'private, max-age=60');
	assert.equal(
		await scriptRes.text(),
		'// https://host.example/extcs/a.js https://site.example',
	);

	// 204 api response strips body cleanly
	const apiRes = await remote.api(
		new Request('https://host.example/extapi', { method: 'POST', body: '{}' }),
		'c1',
	);
	assert.equal(apiRes.status, 204);
	assert.equal(await apiRes.text(), '');

	// shell builds ExtensionShell or returns null when hub returns null
	const shell = await remote.shell(
		{ url: 'https://site.example/' },
		'/rt/',
		'__acc',
	);
	assert.ok(shell !== null);
	assert.equal(
		await remote.shell({ url: 'https://site.example/skip' }, '/rt/', '__acc'),
		null,
	);

	// hub broadcasts change when extensions go away
	hasAny = false;
	notify?.();
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(remote.any, false);
	assert.equal(
		await remote.shell({ url: 'https://site.example/' }, '/rt/', '__acc'),
		null,
	);
});
