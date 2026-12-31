import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('sealerNatives returns null without Worker and snapshots natives before mutation', async () => {
	const origWorker = globalThis.Worker;
	delete globalThis.Worker;
	const missing = await bundleAndImport('src/inject/dom/sealerNatives.ts');
	assert.equal(missing.sealerNatives, null);

	const post = function () {};
	const terminate = function () {};
	class FakeWorker {}
	FakeWorker.prototype.postMessage = post;
	FakeWorker.prototype.terminate = terminate;
	globalThis.Worker = FakeWorker;

	try {
		const mod = await bundleAndImport('src/inject/dom/sealerNatives.ts');
		// Mutate prototype after load to confirm snapshots were retained.
		FakeWorker.prototype.postMessage = () => 'tampered';
		FakeWorker.prototype.terminate = () => 'tampered';

		assert.ok(mod.sealerNatives);
		assert.equal(mod.sealerNatives.Worker, FakeWorker);
		assert.equal(mod.sealerNatives.post, post);
		assert.equal(mod.sealerNatives.terminate, terminate);
		assert.equal(mod.sealerNatives.URL, globalThis.URL);
		assert.equal(mod.sealerNatives.Blob, globalThis.Blob);
		assert.equal(typeof mod.sealerNatives.dataOf, 'function');
		assert.equal(typeof mod.sealerNatives.setTimeout, 'function');
		assert.equal(mod.sealerNatives.now, Date.now);
	} finally {
		if (origWorker === undefined) delete globalThis.Worker;
		else globalThis.Worker = origWorker;
	}
});

test('blobLoads and opaqueCopies track proxy blob mappings and tainted copies', async () => {
	const { blobLoads, opaqueCopies } = await bundleAndImport(
		'src/inject/dom/blobLoads.ts',
	);

	blobLoads.set('blob:https://proxy.test/1', 'https://a.test/img.png');
	assert.equal(
		blobLoads.get('blob:https://proxy.test/1'),
		'https://a.test/img.png',
	);
	blobLoads.delete('blob:https://proxy.test/1');
	assert.equal(blobLoads.get('blob:https://proxy.test/1'), undefined);

	opaqueCopies.add('blob:https://proxy.test/2');
	assert.equal(opaqueCopies.has('blob:https://proxy.test/2'), true);
	opaqueCopies.delete('blob:https://proxy.test/2');
	assert.equal(opaqueCopies.has('blob:https://proxy.test/2'), false);
});

test('rtcStackGlobals re-exports __stompRtcSnap and delegates ownItems', async () => {
	const origSnap = globalThis.__stompRtcSnap;
	const sentinelFetch = () => 'fetch';
	const received = [];
	globalThis.__stompRtcSnap = {
		Reflect,
		Function,
		fetch: sentinelFetch,
		URL,
		Request,
		Response,
		XMLHttpRequest: class XHR {},
		XMLHttpRequestEventTarget: class XHRET {},
		EventSource: class ES {},
		WebSocket: class WS {},
		bindDescriptors: () => {},
		DOMParser: class DP {},
		navigator: { userAgent: 'ua' },
		postMessage: () => {},
		ownIterable: (items) => {
			received.push(items);
			return items;
		},
		isArray: Array.isArray,
		ownMethods: {},
	};

	try {
		const mod = await bundleAndImport('src/inject/dom/rtcStackGlobals.ts');
		assert.equal(mod.fetch, sentinelFetch);
		assert.equal(mod.isArray, Array.isArray);
		assert.deepEqual(mod.ownItems(1, 2, 3), [1, 2, 3]);
		assert.deepEqual(received, [[1, 2, 3]]);
	} finally {
		if (origSnap === undefined) delete globalThis.__stompRtcSnap;
		else globalThis.__stompRtcSnap = origSnap;
	}
});
