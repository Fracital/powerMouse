import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadFrameBridge() {
	const res = await esbuild.build({
		entryPoints: ['src/vdom/FrameBridge.ts'],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('VirtualFrameProxy origin cache preserves postMessage matching and SyntaxError parity', async () => {
	const { VirtualFrameProxy } = await loadFrameBridge();
	const sent = [];
	const port = {
		postMessage(buf) {
			sent.push(buf.byteLength);
		},
		close() {},
	};

	const proxy = new VirtualFrameProxy({
		frameId: 'child-1',
		origin: 'https://EXAMPLE.COM:443/app',
		localOrigin: 'https://example.com:443',
		port,
	});

	proxy.postMessage({ n: 1 }, '*');
	proxy.postMessage({ n: 2 }, '/');
	proxy.postMessage({ n: 3 }, 'https://example.com');
	proxy.postMessage({ n: 4 }, 'https://EXAMPLE.COM/sub?a=1#h');
	proxy.postMessage({ n: 5 }, 'https://other.example');
	proxy.postMessage({ n: 6 }, 'http://example.com');
	assert.equal(sent.length, 4);

	// Repeat calls hit the parsed-origin cache and preserve results.
	proxy.postMessage({ n: 7 }, 'https://example.com');
	proxy.postMessage({ n: 8 }, 'https://other.example');
	assert.equal(sent.length, 5);

	for (const bad of ['', 'not-a-url', 'about:blank', 'data:text/plain,hi']) {
		assert.throws(
			() => proxy.postMessage({ bad }, bad),
			(err) => err instanceof SyntaxError,
		);
	}

	// Same-origin '/' drops when localOrigin is absent or mismatched.
	const noLocalSent = [];
	const noLocal = new VirtualFrameProxy({
		frameId: 'child-2',
		origin: 'https://example.com',
		port: {
			postMessage(buf) {
				noLocalSent.push(buf.byteLength);
			},
			close() {},
		},
	});
	noLocal.postMessage({ a: 1 }, '/');
	noLocal.postMessage({ a: 2 }, 'https://example.com');
	assert.equal(noLocalSent.length, 1);

	const mismatchLocalSent = [];
	const mismatchLocal = new VirtualFrameProxy({
		frameId: 'child-3',
		origin: 'https://child.example',
		localOrigin: 'https://parent.example',
		port: {
			postMessage(buf) {
				mismatchLocalSent.push(buf.byteLength);
			},
			close() {},
		},
	});
	mismatchLocal.postMessage({ a: 1 }, '/');
	mismatchLocal.postMessage({ a: 2 }, '*');
	assert.equal(mismatchLocalSent.length, 1);

	// Opaque 'null' peer origin allows '*' but drops '/' and explicit origins.
	const opaqueSent = [];
	const opaque = new VirtualFrameProxy({
		frameId: 'child-4',
		origin: 'null',
		localOrigin: 'https://example.com',
		port: {
			postMessage(buf) {
				opaqueSent.push(buf.byteLength);
			},
			close() {},
		},
	});
	opaque.postMessage({ a: 1 }, '*');
	opaque.postMessage({ a: 2 }, '/');
	opaque.postMessage({ a: 3 }, 'https://example.com');
	assert.equal(opaqueSent.length, 1);

	// Bounded cache eviction (> 256 origins) stays exact.
	const evictSent = [];
	const evictProxy = new VirtualFrameProxy({
		frameId: 'child-5',
		origin: 'https://h0.example',
		localOrigin: 'https://h0.example',
		port: {
			postMessage(buf) {
				evictSent.push(buf.byteLength);
			},
			close() {},
		},
	});
	for (let i = 0; i < 300; i++) {
		evictProxy.postMessage({ i }, `https://h${i}.example`);
	}
	assert.equal(evictSent.length, 1);
	evictProxy.postMessage({ i: 'again' }, 'https://h0.example:443/x');
	assert.equal(evictSent.length, 2);

	// Closed proxy drops valid targets but still throws on invalid targetOrigin.
	evictProxy.close();
	evictProxy.postMessage({ after: 1 }, '*');
	evictProxy.postMessage({ after: 2 }, '/');
	evictProxy.postMessage({ after: 3 }, 'https://h0.example');
	assert.equal(evictSent.length, 2);
	assert.throws(
		() => evictProxy.postMessage({ after: 4 }, 'invalid'),
		(err) => err instanceof SyntaxError,
	);
});
