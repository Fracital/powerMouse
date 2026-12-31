import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebTransportStandIn() {
	const stubs = {
		'../transport/messages': 'export function postToPort() {}',
		'../transport/ports': `
			export function closePort() {}
			export function onPort() {}
			export function privateChannel() { return [{}, {}]; }
		`,
		'./modules/WebTransport': `
			export function bufferLength(b) { return b.byteLength; }
			export function cancel(t) { clearTimeout(t); }
			export function isView(v) { return ArrayBuffer.isView(v); }
			export function later(fn, ms) { return setTimeout(fn, ms); }
			export function now() { return Date.now(); }
			export function random() { return 0.5; }
		`,
		'./nativeErrors': 'export function withStack(e) { return e; }',
		'./webTransportParts':
			'export const webTransportParts = { carry: () => async () => false };',
	};
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/webTransportStandIn.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		banner: {
			js: 'const ownIterable = (x) => x[Symbol.iterator](); const isArray = Array.isArray;',
		},
		plugins: [
			{
				name: 'stub-wt-deps',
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

function makeEnv({ connectVerdict = null } = {}) {
	class FakeWebTransportError extends Error {
		constructor(init) {
			super(init?.message ?? '');
		}
		get source() {
			return 'stream';
		}
	}
	class FakeDuplex {
		get readable() {
			return null;
		}
		get writable() {
			return null;
		}
		get maxDatagramSize() {
			return 0;
		}
		get incomingMaxAge() {
			return null;
		}
		set incomingMaxAge(_v) {}
		get outgoingMaxAge() {
			return null;
		}
		set outgoingMaxAge(_v) {}
		get incomingMaxBufferedDatagrams() {
			return 0;
		}
		set incomingMaxBufferedDatagrams(_v) {}
		get outgoingMaxBufferedDatagrams() {
			return 0;
		}
		set outgoingMaxBufferedDatagrams(_v) {}
		get incomingHighWaterMark() {
			return 0;
		}
		set incomingHighWaterMark(_v) {}
		get outgoingHighWaterMark() {
			return 0;
		}
		set outgoingHighWaterMark(_v) {}
	}
	class FakeWebTransport {
		get reliability() {
			return 'pending';
		}
		get draining() {
			return null;
		}
		get responseHeaders() {
			return null;
		}
		get ready() {
			return null;
		}
		get closed() {
			return null;
		}
		get protocol() {
			return '';
		}
		get datagrams() {
			return null;
		}
		get incomingBidirectionalStreams() {
			return null;
		}
		get incomingUnidirectionalStreams() {
			return null;
		}
		close() {}
		createBidirectionalStream() {}
		createUnidirectionalStream() {}
	}
	const client = {
		url: { url: new URL('https://app.example/') },
		...(connectVerdict ? { connectVerdict } : {}),
		global: {
			TypeError,
			RangeError,
			DOMException,
			Promise,
			Object,
			Date,
			Uint8Array,
			ReadableStream,
			WritableStream,
			Response,
			navigator: { userAgent: 'Chrome/157.0.0.0' },
			WebTransportError: FakeWebTransportError,
			WebTransportDatagramDuplexStream: FakeDuplex,
		},
	};
	const proxyModule = {
		wrapFunction: (fn, hook) =>
			function (...args) {
				return hook(fn, this, args);
			},
	};
	return { client, FakeWebTransport, proxyModule };
}

test('webTransportStandIn validates URLs, protocols, CSP refusal, close, and datagram tuning', async () => {
	const { standIn } = await loadWebTransportStandIn();
	const { client, FakeWebTransport, proxyModule } = makeEnv({
		connectVerdict: (url) => url.hostname === 'blocked.example',
	});
	const construct = standIn(client, FakeWebTransport, proxyModule);

	assert.throws(
		() => construct(['not a url'], FakeWebTransport),
		(e) => e.name === 'SyntaxError' && /is invalid/.test(e.message),
	);
	assert.throws(
		() => construct(['http://example.com/wt'], FakeWebTransport),
		(e) => e.name === 'SyntaxError' && /must be 'https'/.test(e.message),
	);
	assert.throws(
		() => construct(['https://example.com/wt#frag'], FakeWebTransport),
		(e) => e.name === 'SyntaxError' && /Fragment identifiers/.test(e.message),
	);
	assert.throws(
		() =>
			construct(
				['https://example.com/wt', { protocols: [''] }],
				FakeWebTransport,
			),
		(e) => e.name === 'SyntaxError' && /cannot be empty/.test(e.message),
	);
	assert.throws(
		() =>
			construct(
				['https://example.com/wt', { protocols: ['h3', 'h3'] }],
				FakeWebTransport,
			),
		(e) => e.name === 'SyntaxError' && /Duplicate protocols/.test(e.message),
	);

	// CSP-refused URL rejects ready & closed with session-sourced WebTransportError.
	const blocked = construct(['https://blocked.example/wt'], FakeWebTransport);
	await assert.rejects(
		() => blocked.ready,
		(e) => e.source === 'session' && /Content Security Policy/.test(e.message),
	);
	await assert.rejects(
		() => blocked.closed,
		(e) => e.source === 'session',
	);

	// Datagram properties enforce Chrome 155+ non-negative age & >=1 buffer clamping.
	const d = blocked.datagrams;
	assert.equal(d.maxDatagramSize, 1024);
	d.incomingMaxAge = 250;
	assert.equal(d.incomingMaxAge, 250);
	d.incomingMaxAge = 0;
	assert.equal(d.incomingMaxAge, null);
	assert.throws(() => {
		d.incomingMaxAge = -1;
	}, RangeError);
	assert.throws(() => {
		d.outgoingMaxAge = NaN;
	}, RangeError);
	d.incomingMaxBufferedDatagrams = 0;
	assert.equal(d.incomingMaxBufferedDatagrams, 1);

	// close() validates WebTransportCloseInfo object.
	assert.throws(() => blocked.close('bad'), TypeError);
	assert.doesNotThrow(() => blocked.close({ closeCode: 1, reason: 'bye' }));
});
