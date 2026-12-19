import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}w18-firefox-yt-sidebar-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM';
			export { ScopedStyleEngine } from './src/vdom/ScopedCSS';
			export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge';
		`,
		resolveDir: root,
		sourcefile: 'w18-firefox-yt-sidebar-entry.ts',
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { VirtualDocument, ScopedStyleEngine, installWorkerDomGlobals } =
	await import(pathToFileURL(bundlePath).href);

function createHarness() {
	const calls = [];
	const doc = new VirtualDocument({ url: 'https://www.youtube.com/' });
	const styleEngine = new ScopedStyleEngine('w18-ff-yt');
	const target = Object.create(null);
	const handle = installWorkerDomGlobals(target, {
		doc,
		styleEngine,
		url: 'https://www.youtube.com/',
		origin: 'https://www.youtube.com',
		binaryFetchFn: async (url, init) => {
			calls.push({ url, init });
			return {
				status: 200,
				statusText: 'OK',
				url,
				headers: { 'content-type': 'application/json' },
				body: new TextEncoder().encode('{}'),
			};
		},
	});
	return { target, calls, dispose: () => handle.dispose() };
}

// Simulates Firefox's Request object where `'body' in req` is false and
// `req.body` is undefined, while `req.clone().arrayBuffer()` returns the body.
function makeFirefoxLikeRequest({
	method = 'POST',
	headers = {},
	bytes = new Uint8Array(0),
	bodyUsed = false,
	onClone,
	cloneThrows = false,
} = {}) {
	return {
		method,
		headers,
		bodyUsed,
		clone() {
			onClone?.();
			if (cloneThrows) {
				throw new TypeError('Body has already been consumed.');
			}
			return {
				async arrayBuffer() {
					return bytes.slice().buffer;
				},
			};
		},
		async arrayBuffer() {
			return bytes.slice().buffer;
		},
	};
}

describe('w18 Firefox Request body forwarding in WorkerDomBridge fetch', () => {
	test('forwards POST body when Request lacks .body property (Firefox)', async () => {
		const { target, calls, dispose } = createHarness();
		try {
			const gzipBytes = new Uint8Array([31, 139, 8, 0, 1, 2, 3, 4]);
			const req = makeFirefoxLikeRequest({
				method: 'POST',
				headers: {
					'content-encoding': 'gzip',
					'content-type': 'application/json',
				},
				bytes: gzipBytes,
			});
			assert.equal('body' in req, false);

			const res = await target.fetch(req);
			assert.equal(res.status, 200);
			assert.equal(calls.length, 1);
			assert.ok(calls[0].init.body instanceof Uint8Array);
			assert.deepEqual(calls[0].init.body, gzipBytes);
			assert.equal(calls[0].init.headers['content-encoding'], 'gzip');
		} finally {
			dispose();
		}
	});

	test('forwards body for lowercase post method on Request lacking .body', async () => {
		const { target, calls, dispose } = createHarness();
		try {
			const payload = new TextEncoder().encode('{"context":{}}');
			const req = makeFirefoxLikeRequest({
				method: 'post',
				headers: { 'content-type': 'application/json' },
				bytes: payload,
			});
			await target.fetch(req);
			assert.equal(calls.length, 1);
			assert.deepEqual(calls[0].init.body, payload);
		} finally {
			dispose();
		}
	});

	test('keeps body undefined for empty POST Request lacking .body', async () => {
		const { target, calls, dispose } = createHarness();
		try {
			const req = makeFirefoxLikeRequest({
				method: 'POST',
				bytes: new Uint8Array(0),
			});
			await target.fetch(req);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].init.body, undefined);
		} finally {
			dispose();
		}
	});

	test('does not clone GET or HEAD Request lacking .body', async () => {
		const { target, calls, dispose } = createHarness();
		try {
			let cloneCalls = 0;
			const getReq = makeFirefoxLikeRequest({
				method: 'GET',
				bytes: new Uint8Array([1, 2, 3]),
				onClone: () => {
					cloneCalls += 1;
				},
			});
			const headReq = makeFirefoxLikeRequest({
				method: 'HEAD',
				bytes: new Uint8Array([1, 2, 3]),
				onClone: () => {
					cloneCalls += 1;
				},
			});
			await target.fetch(getReq);
			await target.fetch(headReq);
			assert.equal(cloneCalls, 0);
			assert.equal(calls.length, 2);
			assert.equal(calls[0].init.body, undefined);
			assert.equal(calls[1].init.body, undefined);
		} finally {
			dispose();
		}
	});

	test('handles already-consumed Request and throwing clone() without rejecting', async () => {
		const { target, calls, dispose } = createHarness();
		try {
			const usedReq = makeFirefoxLikeRequest({
				method: 'POST',
				bodyUsed: true,
				bytes: new Uint8Array([9, 8, 7]),
			});
			const throwingCloneReq = makeFirefoxLikeRequest({
				method: 'POST',
				cloneThrows: true,
				bytes: new Uint8Array([9, 8, 7]),
			});
			await target.fetch(usedReq);
			await target.fetch(throwingCloneReq);
			assert.equal(calls.length, 2);
			assert.equal(calls[0].init.body, undefined);
			assert.equal(calls[1].init.body, undefined);
		} finally {
			dispose();
		}
	});

	test('still forwards body when explicit .body property is present (Chromium)', async () => {
		const { target, calls, dispose } = createHarness();
		try {
			const payload = new Uint8Array([10, 20, 30]);
			const req = {
				method: 'POST',
				headers: { 'content-type': 'application/octet-stream' },
				body: {},
				bodyUsed: false,
				clone() {
					return {
						async arrayBuffer() {
							return payload.slice().buffer;
						},
					};
				},
			};
			await target.fetch(req);
			assert.equal(calls.length, 1);
			assert.deepEqual(calls[0].init.body, payload);
		} finally {
			dispose();
		}
	});
});
