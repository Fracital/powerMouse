import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stomp-virtual',
				setup(b) {
					b.onResolve({ filter: /^stomp:/ }, (args) => ({
						path: args.path,
						namespace: 'stomp-virtual',
					}));
					b.onLoad({ filter: /.*/, namespace: 'stomp-virtual' }, () => ({
						contents: 'export default {};',
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('syncAnswer returns worker cookies, clamps wait deadline, and bails safely on throw or non-worker response', async () => {
	const prevXHR = globalThis.XMLHttpRequest;
	let nextHeader = '1';
	const nextBody = 'k=v';
	let shouldThrow = false;
	const openedUrls = [];

	globalThis.XMLHttpRequest = class FakeXHR {
		open(method, url) {
			openedUrls.push([method, url]);
		}
		setRequestHeader() {}
		send() {
			if (shouldThrow) throw new Error('CSP refused');
		}
		getResponseHeader(name) {
			return name.toLowerCase() === 'x-stomp-sync-answer' ? nextHeader : null;
		}
		get responseText() {
			return nextBody;
		}
	};

	try {
		const { syncAnswer } = await loadModule('src/inject/dom/syncAnswer.ts');
		const client = {
			directory: '/stomp/k/',
			syncAnswers: true,
			url: new URL('https://example.com/'),
			config: {},
			nativeFetch: async () => {},
		};

		// Normal worker answer
		const got = syncAnswer(client, 'req1', Date.now() + 5000);
		assert.equal(got, '; k=v');
		assert.equal(openedUrls[0][0], 'GET');
		assert.ok(openedUrls[0][1].startsWith('/stomp/k/xhr?a=req1&w='));

		// Past deadline clamps w=0
		syncAnswer(client, 'req2', Date.now() - 100);
		assert.equal(openedUrls[1][1], '/stomp/k/xhr?a=req2&w=0');

		// Thrown XHR on Firefox (syncAnswers === true) returns null (bail immediately)
		shouldThrow = true;
		assert.equal(syncAnswer(client, 'req3', Date.now() + 1000), null);

		// Missing SYNC_ANSWER_HEADER disables further asks in this realm
		shouldThrow = false;
		nextHeader = null;
		assert.equal(syncAnswer(client, 'req4', Date.now() + 1000), '');
		const countAfterDisable = openedUrls.length;
		assert.equal(syncAnswer(client, 'req5', Date.now() + 1000), '');
		assert.equal(openedUrls.length, countAfterDisable);
	} finally {
		if (prevXHR === undefined) delete globalThis.XMLHttpRequest;
		else globalThis.XMLHttpRequest = prevXHR;
	}
});

test('sync bridge base64 and syncAsk constants round-trip empty, short, and long payloads', async () => {
	const { encodeBase64, decodeBase64 } = await loadModule('src/base64.ts');
	const { SYNC_ANSWER_HEADER, SYNC_PROBE_HEADER, SYNC_ASK_MS } =
		await loadModule('src/syncAsk.ts');

	assert.equal(SYNC_ANSWER_HEADER, 'x-stomp-sync-answer');
	assert.equal(SYNC_PROBE_HEADER, 'x-stomp-sync-probe');
	assert.ok(Number.isFinite(SYNC_ASK_MS) && SYNC_ASK_MS > 0);

	assert.equal(encodeBase64(new Uint8Array(0)), '');
	assert.deepEqual(Array.from(decodeBase64('')), []);

	// Test both short (<= 48) and long (> 48 pair table) paths for rem 0, 1, 2
	for (const len of [1, 2, 3, 47, 48, 49, 50, 51, 256, 257, 258]) {
		const buf = new Uint8Array(len);
		for (let i = 0; i < len; i++) buf[i] = (i * 37 + 13) & 0xff;
		const encoded = encodeBase64(buf);
		assert.equal(encoded, Buffer.from(buf).toString('base64'));
		assert.deepEqual(Array.from(decodeBase64(encoded)), Array.from(buf));
		// Unpadded decode matches too
		const unpadded = encoded.replace(/=+$/, '');
		assert.deepEqual(Array.from(decodeBase64(unpadded)), Array.from(buf));
	}
});
