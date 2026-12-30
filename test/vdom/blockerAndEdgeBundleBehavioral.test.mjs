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

const blockerMod = await loadTsModule('src/server/blocker.ts');
const edgeMod = await loadTsModule('src/server/edgeBundle.ts');

test('blocker scriptletKey is deterministic and Blocker returns safe defaults when unready', () => {
	const k1 = blockerMod.scriptletKey('console.log(1);');
	const k2 = blockerMod.scriptletKey('console.log(1);');
	const k3 = blockerMod.scriptletKey('console.log(2);');
	assert.equal(k1, k2);
	assert.notEqual(k1, k3);
	assert.ok(k1.length > 0);

	const b = new blockerMod.Blocker({
		fetch: async () => new Response('', { status: 404 }),
		wasmUrl: 'https://invalid.local/blocker.wasm',
		defaultLists: [],
	});
	assert.equal(
		b.check(
			'https://ads.example/a.js',
			'https://site.example/',
			'script',
			'GET',
		),
		null,
	);
	assert.equal(b.cosmetic('https://site.example/'), null);
	assert.deepEqual(b.classIds(['ad'], ['banner'], []), []);
});

test('edgeBundle buildBareResponseFromEntry handles 204 null-body and preserves headers', async () => {
	const r204 = edgeMod.buildBareResponseFromEntry({
		url: 'https://api.example/empty',
		status: 204,
		statusText: 'No Content',
		headers: [['x-test', '1']],
		payload: new Uint8Array([1, 2, 3]),
	});
	assert.equal(r204.status, 204);
	assert.equal(r204.body, null);
	assert.equal(r204.headers.get('x-test'), '1');

	const r200 = edgeMod.buildBareResponseFromEntry({
		url: 'https://api.example/data',
		status: 200,
		statusText: 'OK',
		headers: [['content-type', 'text/plain']],
		payload: new TextEncoder().encode('hello'),
	});
	assert.equal(r200.status, 200);
	assert.equal(await r200.text(), 'hello');
});

test('edgeBundle swCanHydrateSsrState rejects closures, listeners, and timers', () => {
	assert.equal(
		edgeMod.swCanHydrateSsrState({
			globals: { count: 1, title: 'ok' },
			heap: {
				globals: { count: 1, title: 'ok' },
				domListeners: [],
				timers: [],
			},
		}),
		true,
	);
	assert.equal(
		edgeMod.swCanHydrateSsrState({
			globals: {},
			heap: {
				globals: {},
				objects: [{ k: 'closure' }],
				domListeners: [],
				timers: [],
			},
		}),
		false,
	);
	assert.equal(
		edgeMod.swCanHydrateSsrState({
			globals: {},
			heap: { globals: {}, domListeners: [{ id: 1 }], timers: [] },
		}),
		false,
	);
	assert.equal(
		edgeMod.swCanHydrateSsrState({
			globals: {},
			pendingTimers: [{ id: 1 }],
		}),
		false,
	);
});

test('edgeBundle injectSwSsrHydrationBootstrap escapes script closing tags safely', () => {
	const html =
		'<!doctype html><html><head></head><body><div id="app">hi</div></body></html>';
	const out = edgeMod.injectSwSsrHydrationBootstrap(
		html,
		{
			globals: { evil: '</script><script>alert(1)</script>' },
			heap: {
				globals: { evil: '</script><script>alert(1)</script>' },
				domListeners: [],
				timers: [],
			},
		},
		'https://site.example/',
	);
	assert.ok(typeof out === 'string' && out.length > html.length);
	assert.ok(
		!out.includes('</script><script>alert(1)'),
		'expected </script inside hydration JSON to be escaped',
	);
});
