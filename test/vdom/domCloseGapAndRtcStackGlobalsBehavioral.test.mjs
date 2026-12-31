import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle(entry, stubs = {}) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /.*/ }, (args) => {
						if (Object.hasOwn(stubs, args.path)) {
							return { path: args.path, namespace: 'stub' };
						}
						return null;
					});
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs[args.path],
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('src/inject/dom/closeGap.ts invokes closeGapView on document at load time', async (t) => {
	const fakeDoc = { id: 'doc-gap-test' };
	const calls = [];
	const prevDoc = globalThis.document;
	const prevRecord = globalThis.__recordCloseGap;
	globalThis.document = fakeDoc;
	globalThis.__recordCloseGap = (d) => calls.push(d);
	t.after(() => {
		if (prevDoc === undefined) delete globalThis.document;
		else globalThis.document = prevDoc;
		if (prevRecord === undefined) delete globalThis.__recordCloseGap;
		else globalThis.__recordCloseGap = prevRecord;
	});

	await loadBundle('src/inject/dom/closeGap.ts', {
		'../../gapView':
			'export function closeGapView(doc) { globalThis.__recordCloseGap(doc); }',
	});
	assert.deepEqual(calls, [fakeDoc]);
});

test('src/inject/dom/rtcStackGlobals.ts re-exports __stompRtcSnap bindings and delegates ownItems', async (t) => {
	const prev = globalThis.__stompRtcSnap;
	const seen = [];
	const snap = {
		Reflect: globalThis.Reflect,
		Function: globalThis.Function,
		fetch: () => 'fetch',
		URL: globalThis.URL,
		Request: globalThis.Request,
		Response: globalThis.Response,
		XMLHttpRequest: function XHR() {},
		XMLHttpRequestEventTarget: function XHREventTarget() {},
		EventSource: function ES() {},
		WebSocket: function WS() {},
		bindDescriptors: () => 'bind',
		DOMParser: function DP() {},
		navigator: { userAgent: 'ua' },
		postMessage: () => 'post',
		ownIterable: (items) => {
			seen.push(items);
			return items;
		},
		isArray: Array.isArray,
		ownMethods: {},
	};
	globalThis.__stompRtcSnap = snap;
	t.after(() => {
		if (prev === undefined) delete globalThis.__stompRtcSnap;
		else globalThis.__stompRtcSnap = prev;
	});

	const mod = await loadBundle('src/inject/dom/rtcStackGlobals.ts');
	assert.equal(mod.Reflect, snap.Reflect);
	assert.equal(mod.fetch, snap.fetch);
	assert.equal(mod.bindDescriptors, snap.bindDescriptors);
	assert.equal(mod.navigator, snap.navigator);
	assert.equal(mod.isArray, Array.isArray);
	assert.deepEqual(mod.ownItems('a', 'b'), ['a', 'b']);
	assert.deepEqual(seen, [['a', 'b']]);
});
