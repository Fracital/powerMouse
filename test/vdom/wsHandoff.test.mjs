import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import {
	adoptWsHandoff,
	createShadowFrame,
	decodePageBundleStream,
	decodeWsHandoffPayload,
	deriveResponseKey,
	EdgeBundleClient,
	encodeHandoffWireFrame,
	encodePageBundleFrame,
	encodeTrailerPayload,
	encodeWsHandoffPayload,
	ENTRY_WS_HANDOFF,
	fnv1a64UrlHash,
	HandoffWireStreamDecoder,
	PB_ENCODING_RAW,
	PB_ENTRY_TYPE,
	WS_HANDOFF_OP_BINARY,
	WS_HANDOFF_OP_CLOSE,
	WS_HANDOFF_OP_PING,
	WS_HANDOFF_OP_PONG,
	WS_HANDOFF_OP_TEXT,
	WS_HANDOFF_PORT,
	WS_HANDOFF_SENTINEL_SUFFIX,
} from '../../dist/vdom.mjs';

const TOKEN_A = '0123456789abcdef0123456789abcdef';
const TOKEN_B = 'fedcba9876543210fedcba9876543210';
const DISCORD_WS_URL = 'wss://remote-auth-gateway.discord.gg/?v=2';

let swTempDir;
let Cookies;
let SwEdgeBundleManager;
let getPublicSuffix;

before(async () => {
	swTempDir = mkdtempSync(join(tmpdir(), 'stomp-ws-handoff-sw-'));
	const outFile = join(swTempDir, 'swEdgeBundle.mjs');
	await esbuild.build({
		stdin: {
			contents: `
				export { default as Cookies } from './src/server/Cookies.ts';
				export { SwEdgeBundleManager } from './src/server/edgeBundle.ts';
				export { getPublicSuffix } from './src/suffix.ts';
			`,
			resolveDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		outfile: outFile,
	});
	const mod = await import(pathToFileURL(outFile).href);
	Cookies = mod.Cookies;
	SwEdgeBundleManager = mod.SwEdgeBundleManager;
	getPublicSuffix = mod.getPublicSuffix;
});

after(() => {
	if (swTempDir) rmSync(swTempDir, { recursive: true, force: true });
});

function concatBytes(chunks) {
	const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.byteLength;
	}
	return out;
}

function createFakeHostContainer() {
	const makeEl = (tag) => {
		const attrs = new Map();
		const styleMap = new Map();
		const children = [];
		const el = {
			tagName: tag.toUpperCase(),
			nodeType: 1,
			attributes: attrs,
			children,
			childNodes: children,
			parentNode: null,
			style: {
				setProperty: (k, v) => styleMap.set(k, v),
				removeProperty: (k) => styleMap.delete(k),
				getPropertyValue: (k) => styleMap.get(k) ?? '',
			},
			setAttribute: (k, v) => attrs.set(k, String(v)),
			getAttribute: (k) => attrs.get(k) ?? null,
			removeAttribute: (k) => attrs.delete(k),
			appendChild: (child) => {
				child.parentNode = el;
				children.push(child);
				return child;
			},
			removeChild: (child) => {
				const idx = children.indexOf(child);
				if (idx !== -1) children.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			insertBefore: (child, ref) => {
				child.parentNode = el;
				const idx = ref ? children.indexOf(ref) : -1;
				if (idx === -1) children.push(child);
				else children.splice(idx, 0, child);
				return child;
			},
			addEventListener: () => {},
			removeEventListener: () => {},
			getBoundingClientRect: () => ({
				left: 0,
				top: 0,
				width: 1280,
				height: 720,
				right: 1280,
				bottom: 720,
			}),
		};
		return el;
	};
	const shadowRoot = makeEl('shadow-root');
	const ownerDocument = {
		createElement: (tag) => makeEl(tag),
		createElementNS: (_ns, tag) => makeEl(tag),
		createTextNode: (data) => ({
			nodeType: 3,
			data: String(data),
			textContent: String(data),
			parentNode: null,
		}),
		createComment: (data) => ({
			nodeType: 8,
			data: String(data),
			parentNode: null,
		}),
	};
	const container = makeEl('div');
	container.ownerDocument = ownerDocument;
	container.attachShadow = () => shadowRoot;
	return { container, shadowRoot };
}

test('ENTRY_WS_HANDOFF (12) wire encode/decode and validation', async () => {
	assert.equal(ENTRY_WS_HANDOFF, 12);
	assert.equal(PB_ENTRY_TYPE.WS_HANDOFF, 12);

	const reqKey = new Uint8Array(16).fill(0x55);
	const respKey = deriveResponseKey(reqKey);
	const payloadObj = {
		token: TOKEN_A,
		url: DISCORD_WS_URL,
		origin: 'https://discord.com',
		protocol: '',
		ttlMs: 30_000,
		bufferedFrames: [
			{
				opcode: WS_HANDOFF_OP_TEXT,
				data: JSON.stringify({ op: 'hello', heartbeat_interval: 41250 }),
			},
		],
	};

	const handoffFrame = encodePageBundleFrame(
		{
			entryType: PB_ENTRY_TYPE.WS_HANDOFF,
			encoding: PB_ENCODING_RAW,
			status: 101,
			urlHash: fnv1a64UrlHash(DISCORD_WS_URL),
			finalUrl: DISCORD_WS_URL,
			contentType: 'application/json',
			headers: [],
			payload: encodeWsHandoffPayload(payloadObj),
		},
		respKey,
	);
	const trailerFrame = encodePageBundleFrame(
		{
			entryType: PB_ENTRY_TYPE.TRAILER,
			encoding: PB_ENCODING_RAW,
			status: 200,
			urlHash: 0n,
			finalUrl: '',
			contentType: '',
			headers: [],
			payload: encodeTrailerPayload({
				totalEntries: 1,
				edgeElapsedMs: 12,
				skippedCached: 0,
			}),
		},
		respKey,
	);

	const decoded = await decodePageBundleStream(
		concatBytes([handoffFrame, trailerFrame]),
		respKey,
	);
	assert.equal(decoded.wsHandoffEntries.length, 1);
	const parsed = decodeWsHandoffPayload(decoded.wsHandoffEntries[0].payload);
	assert.deepEqual(parsed, payloadObj);

	// Invalid token and non-WS URL are rejected.
	assert.throws(() =>
		decodeWsHandoffPayload(
			new TextEncoder().encode(
				JSON.stringify({ token: 'bad', url: DISCORD_WS_URL }),
			),
		),
	);
	assert.throws(() =>
		decodeWsHandoffPayload(
			new TextEncoder().encode(
				JSON.stringify({ token: TOKEN_A, url: 'https://discord.com/login' }),
			),
		),
	);
});

test('HandoffWireStreamDecoder handles split chunks across 5-byte headers and payloads', () => {
	const dec = new HandoffWireStreamDecoder();
	const f1 = new Uint8Array(
		encodeHandoffWireFrame(
			WS_HANDOFF_OP_TEXT,
			new TextEncoder().encode('{"op":"hello"}'),
		),
	);
	const f2 = new Uint8Array(
		encodeHandoffWireFrame(
			WS_HANDOFF_OP_BINARY,
			new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
		),
	);
	const combined = concatBytes([f1, f2]);

	const out = [];
	for (let i = 0; i < combined.length; i += 3) {
		out.push(...dec.push(combined.subarray(i, i + 3)));
	}
	assert.equal(out.length, 2);
	assert.equal(out[0].opcode, WS_HANDOFF_OP_TEXT);
	assert.equal(new TextDecoder().decode(out[0].payload), '{"op":"hello"}');
	assert.equal(out[1].opcode, WS_HANDOFF_OP_BINARY);
	assert.deepEqual(Array.from(out[1].payload), [0xde, 0xad, 0xbe, 0xef]);
});

test('adoptWsHandoff replays bufferedFrames on open, pumps bidirectionally, and replies to pings', async () => {
	const channel = new MessageChannel();
	const edgePort = channel.port1;
	const clientPort = channel.port2;
	const edgeDec = new HandoffWireStreamDecoder();
	const receivedAtEdge = [];

	edgePort.onmessage = (ev) => {
		const msg = ev.data;
		if (msg.type === 'data') {
			for (const frame of edgeDec.push(new Uint8Array(msg.data))) {
				receivedAtEdge.push(frame);
				if (frame.opcode === WS_HANDOFF_OP_TEXT) {
					// Send a ping + reply text frame back to client.
					const ping = encodeHandoffWireFrame(
						WS_HANDOFF_OP_PING,
						new TextEncoder().encode('ka'),
					);
					const reply = encodeHandoffWireFrame(
						WS_HANDOFF_OP_TEXT,
						new TextEncoder().encode('{"op":"nonce_proof"}'),
					);
					edgePort.postMessage({ type: 'data', data: ping }, [ping]);
					edgePort.postMessage({ type: 'data', data: reply }, [reply]);
				}
			}
		}
	};
	edgePort.start();

	let openedHost = '';
	let openedPortNum = 0;
	let fallbackCalled = false;
	const events = [];

	const socket = adoptWsHandoff(
		{
			token: TOKEN_A,
			url: DISCORD_WS_URL,
			origin: 'https://discord.com',
			protocol: 'json',
			ttlMs: 30_000,
			bufferedFrames: [
				{ opcode: WS_HANDOFF_OP_TEXT, data: '{"op":"hello"}' },
				{ opcode: WS_HANDOFF_OP_BINARY, data: 'AQID', encoding: 'base64' },
			],
		},
		async (host, port) => {
			openedHost = host;
			openedPortNum = port;
			return clientPort;
		},
		(protocol) => events.push(['open', protocol]),
		(data) => {
			if (data instanceof ArrayBuffer) {
				events.push(['binary', Array.from(new Uint8Array(data))]);
			} else {
				events.push(['text', data]);
			}
		},
		(code, reason) => events.push(['close', code, reason]),
		() => {
			fallbackCalled = true;
			return null;
		},
	);

	// Queue a send before openTcpStream resolves to verify queuing + flushing.
	socket.send('{"op":"init"}');

	await new Promise((r) => setTimeout(r, 80));

	assert.equal(fallbackCalled, false);
	assert.equal(openedHost, `${TOKEN_A}${WS_HANDOFF_SENTINEL_SUFFIX}`);
	assert.equal(openedPortNum, WS_HANDOFF_PORT);

	assert.deepEqual(events[0], ['open', 'json']);
	assert.deepEqual(events[1], ['text', '{"op":"hello"}']);
	assert.deepEqual(events[2], ['binary', [1, 2, 3]]);
	assert.deepEqual(events[3], ['text', '{"op":"nonce_proof"}']);

	// Verify edge received both the queued `init` and the auto-Pong for `ka`.
	assert.equal(receivedAtEdge.length >= 2, true);
	assert.equal(receivedAtEdge[0].opcode, WS_HANDOFF_OP_TEXT);
	assert.equal(
		new TextDecoder().decode(receivedAtEdge[0].payload),
		'{"op":"init"}',
	);
	assert.equal(receivedAtEdge[1].opcode, WS_HANDOFF_OP_PONG);
	assert.equal(new TextDecoder().decode(receivedAtEdge[1].payload), 'ka');

	socket.close(1000, 'bye');
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(
		receivedAtEdge.some((f) => f.opcode === WS_HANDOFF_OP_CLOSE),
		true,
	);
	edgePort.close();
});

test('adoptWsHandoff falls back seamlessly when openTcpStream rejects', async () => {
	const fallbackSent = [];
	let fallbackClosed = false;
	let openCalled = false;

	const socket = adoptWsHandoff(
		{
			token: TOKEN_B,
			url: DISCORD_WS_URL,
			origin: 'https://discord.com',
			protocol: '',
			ttlMs: 30_000,
			bufferedFrames: [{ opcode: WS_HANDOFF_OP_TEXT, data: '{"op":"hello"}' }],
		},
		async () => {
			throw new Error('handoff expired (0x42)');
		},
		() => {
			openCalled = true;
		},
		() => {},
		() => {},
		() => {
			openCalled = true;
			return {
				send: (d) => fallbackSent.push(d),
				close: () => {
					fallbackClosed = true;
				},
			};
		},
	);

	socket.send('queued-before-fallback');
	await new Promise((r) => setTimeout(r, 25));

	assert.equal(openCalled, true);
	assert.deepEqual(fallbackSent, ['queued-before-fallback']);
	socket.close(1000, 'done');
	assert.equal(fallbackClosed, true);
});

test('adoptWsHandoff falls back seamlessly on immediate async Wisp close (0x42)', async () => {
	const channel = new MessageChannel();
	const edgePort = channel.port1;
	const clientPort = channel.port2;
	const fallbackSent = [];
	let fallbackInvoked = false;
	let closeFired = false;

	const socket = adoptWsHandoff(
		{
			token: TOKEN_B,
			url: DISCORD_WS_URL,
			origin: 'https://discord.com',
			protocol: '',
			ttlMs: 30_000,
			bufferedFrames: [{ opcode: WS_HANDOFF_OP_TEXT, data: '{"op":"hello"}' }],
		},
		async () => {
			// Simulate Wisp resolving synchronously, then rejecting asynchronously with 0x42 close.
			setTimeout(() => {
				edgePort.postMessage({ type: 'close', reason: 'unreachable' });
				edgePort.close();
			}, 10);
			return clientPort;
		},
		() => {
			throw new Error(
				'handoff onopen must not fire when Wisp rejects immediately',
			);
		},
		() => {},
		() => {
			closeFired = true;
		},
		() => {
			fallbackInvoked = true;
			return {
				send: (d) => fallbackSent.push(d),
				close: () => {},
			};
		},
	);

	socket.send('queued-before-async-close');
	await new Promise((r) => setTimeout(r, 60));

	assert.equal(fallbackInvoked, true);
	assert.equal(closeFired, false);
	assert.deepEqual(fallbackSent, ['queued-before-async-close']);
});

test('ShadowFrame adopts ENTRY_WS_HANDOFF for Discord /login QR boot with crypto.subtle', async () => {
	const discordLoginHtml = `<!doctype html>
<html>
<head><title>Discord</title></head>
<body>
<div id="qr-root">loading...</div>
<script>
(async () => {
	const pair = await crypto.subtle.generateKey(
		{
			name: 'RSA-OAEP',
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: 'SHA-256',
		},
		true,
		['encrypt', 'decrypt']
	);
	const spki = await crypto.subtle.exportKey('spki', pair.publicKey);
	const pubB64 = btoa(String.fromCharCode(...new Uint8Array(spki)));

	const ws = new WebSocket('${DISCORD_WS_URL}');
	ws.addEventListener('message', async (ev) => {
		const msg = JSON.parse(ev.data);
		if (msg.op === 'hello') {
			ws.send(JSON.stringify({ op: 'init', encoded_public_key: pubB64 }));
		} else if (msg.op === 'nonce_proof') {
			const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(msg.encrypted_nonce));
			const proof = btoa(String.fromCharCode(...new Uint8Array(digest)));
			ws.send(JSON.stringify({ op: 'nonce_proof', proof }));
		} else if (msg.op === 'pending_remote_init') {
			const root = document.getElementById('qr-root');
			root.innerHTML = '<svg data-qr-fingerprint="' + msg.fingerprint + '"><rect width="128" height="128"/></svg>';
		}
	});
})();
</script>
</body>
</html>`;

	const mockFetch = async (_endpoint, init) => {
		const reqBytes = new Uint8Array(init.body);
		const reqKey = reqBytes.subarray(0, 16);
		const respKey = deriveResponseKey(reqKey);

		const htmlFrame = encodePageBundleFrame(
			{
				entryType: PB_ENTRY_TYPE.HTML,
				encoding: PB_ENCODING_RAW,
				status: 200,
				urlHash: fnv1a64UrlHash('https://discord.com/login'),
				finalUrl: 'https://discord.com/login',
				contentType: 'text/html; charset=utf-8',
				headers: [['content-type', 'text/html; charset=utf-8']],
				payload: new TextEncoder().encode(discordLoginHtml),
			},
			respKey,
		);
		const wsHandoffFrame = encodePageBundleFrame(
			{
				entryType: PB_ENTRY_TYPE.WS_HANDOFF,
				encoding: PB_ENCODING_RAW,
				status: 101,
				urlHash: fnv1a64UrlHash(DISCORD_WS_URL),
				finalUrl: DISCORD_WS_URL,
				contentType: 'application/json',
				headers: [],
				payload: encodeWsHandoffPayload({
					token: TOKEN_A,
					url: DISCORD_WS_URL,
					origin: 'https://discord.com',
					protocol: '',
					ttlMs: 30_000,
					bufferedFrames: [
						{
							opcode: WS_HANDOFF_OP_TEXT,
							data: JSON.stringify({
								op: 'hello',
								timeout_ms: 120000,
								heartbeat_interval: 41250,
							}),
						},
					],
				}),
			},
			respKey,
		);
		const trailerFrame = encodePageBundleFrame(
			{
				entryType: PB_ENTRY_TYPE.TRAILER,
				encoding: PB_ENCODING_RAW,
				status: 200,
				urlHash: 0n,
				finalUrl: '',
				contentType: '',
				headers: [],
				payload: encodeTrailerPayload({
					totalEntries: 2,
					edgeElapsedMs: 8,
					skippedCached: 0,
				}),
			},
			respKey,
		);
		return new Response(
			concatBytes([htmlFrame, wsHandoffFrame, trailerFrame]),
			{
				status: 200,
				headers: { 'content-type': 'application/octet-stream' },
			},
		);
	};

	let fallbackWsCalls = 0;
	let adoptedTargetHost = '';
	const edgePorts = [];

	const { container } = createFakeHostContainer();
	const frame = createShadowFrame(container, {
		inProcess: true,
		edgeBundle: new EdgeBundleClient({
			endpoint: '/_pb',
			fetchImpl: mockFetch,
		}),
		connectWebSocket: () => {
			fallbackWsCalls += 1;
			return [() => {}, () => {}];
		},
		openTcpStream: async (host, port) => {
			adoptedTargetHost = `${host}:${port}`;
			const ch = new MessageChannel();
			const edgePort = ch.port1;
			edgePorts.push(edgePort);
			const dec = new HandoffWireStreamDecoder();
			edgePort.onmessage = (ev) => {
				if (ev.data?.type !== 'data') return;
				for (const f of dec.push(new Uint8Array(ev.data.data))) {
					if (f.opcode !== WS_HANDOFF_OP_TEXT) continue;
					const msg = JSON.parse(new TextDecoder().decode(f.payload));
					if (msg.op === 'init' && typeof msg.encoded_public_key === 'string') {
						const out = encodeHandoffWireFrame(
							WS_HANDOFF_OP_TEXT,
							new TextEncoder().encode(
								JSON.stringify({
									op: 'nonce_proof',
									encrypted_nonce: 'discord-test-nonce',
								}),
							),
						);
						edgePort.postMessage({ type: 'data', data: out }, [out]);
					} else if (
						msg.op === 'nonce_proof' &&
						typeof msg.proof === 'string'
					) {
						const out = encodeHandoffWireFrame(
							WS_HANDOFF_OP_TEXT,
							new TextEncoder().encode(
								JSON.stringify({
									op: 'pending_remote_init',
									fingerprint: 'qr-fingerprint-instant-42',
								}),
							),
						);
						edgePort.postMessage({ type: 'data', data: out }, [out]);
					}
				}
			};
			edgePort.start();
			return ch.port2;
		},
	});

	try {
		await frame.navigate('https://discord.com/login');
		// Wait for RSA-OAEP keygen + WS handoff round-trip inside VDOM worker.
		let qrFingerprint = null;
		const deadline = Date.now() + 3000;
		while (Date.now() < deadline) {
			qrFingerprint = await frame.eval(
				`document.querySelector('#qr-root svg')?.getAttribute('data-qr-fingerprint') || null`,
			);
			if (qrFingerprint) break;
			await new Promise((r) => setTimeout(r, 25));
		}

		assert.equal(qrFingerprint, 'qr-fingerprint-instant-42');
		assert.equal(
			adoptedTargetHost,
			`${TOKEN_A}${WS_HANDOFF_SENTINEL_SUFFIX}:${WS_HANDOFF_PORT}`,
		);
		assert.equal(fallbackWsCalls, 0);
	} finally {
		frame.dispose();
		for (const p of edgePorts) p.close();
	}
});

test('SwEdgeBundleManager parses ENTRY_WS_HANDOFF and enforces single-use + TTL', async () => {
	const swFetch = async (_endpoint, init) => {
		const reqBytes = new Uint8Array(init.body);
		const respKey = deriveResponseKey(reqBytes.subarray(0, 16));
		const htmlFrame = encodePageBundleFrame(
			{
				entryType: PB_ENTRY_TYPE.HTML,
				encoding: PB_ENCODING_RAW,
				status: 200,
				urlHash: fnv1a64UrlHash('https://discord.com/login'),
				finalUrl: 'https://discord.com/login',
				contentType: 'text/html; charset=utf-8',
				headers: [],
				payload: new TextEncoder().encode('<html><body>Discord</body></html>'),
			},
			respKey,
		);
		const wsFrame = encodePageBundleFrame(
			{
				entryType: PB_ENTRY_TYPE.WS_HANDOFF,
				encoding: PB_ENCODING_RAW,
				status: 101,
				urlHash: fnv1a64UrlHash(DISCORD_WS_URL),
				finalUrl: DISCORD_WS_URL,
				contentType: 'application/json',
				headers: [],
				payload: encodeWsHandoffPayload({
					token: TOKEN_B,
					url: DISCORD_WS_URL,
					origin: 'https://discord.com',
					protocol: '',
					ttlMs: 30_000,
					bufferedFrames: [
						{ opcode: WS_HANDOFF_OP_TEXT, data: '{"op":"hello"}' },
					],
				}),
			},
			respKey,
		);
		const trailerFrame = encodePageBundleFrame(
			{
				entryType: PB_ENTRY_TYPE.TRAILER,
				encoding: PB_ENCODING_RAW,
				status: 200,
				urlHash: 0n,
				finalUrl: '',
				contentType: '',
				headers: [],
				payload: encodeTrailerPayload({
					totalEntries: 2,
					edgeElapsedMs: 5,
					skippedCached: 0,
				}),
			},
			respKey,
		);
		return new Response(concatBytes([htmlFrame, wsFrame, trailerFrame]), {
			status: 200,
			headers: { 'content-type': 'application/octet-stream' },
		});
	};

	const manager = new SwEdgeBundleManager({
		endpoint: '/_pb',
		fetchImpl: swFetch,
		publicSuffix: getPublicSuffix,
	});
	const cookies = new Cookies();
	const res = await manager.fetchNavigation({
		url: new URL('https://discord.com/login'),
		method: 'GET',
		requestHeaders: new Headers(),
		cookies,
		cookieContext: {
			destination: 'document',
			mode: 'navigate',
			sameSite: 'none',
			topLevel: true,
		},
		allowCookies: false,
	});
	assert.ok(res);
	await res.background;

	const peeked = manager.peekWsHandoff(DISCORD_WS_URL);
	assert.equal(peeked?.token, TOKEN_B);

	const consumed = manager.consumeWsHandoff(DISCORD_WS_URL);
	assert.equal(consumed?.token, TOKEN_B);
	assert.equal(manager.consumeWsHandoff(DISCORD_WS_URL), null);
});

test('ShadowFrame handleWsCommand ignores stale replaced socket callbacks and avoids leaking on sync close', () => {
	const { container } = createFakeHostContainer();
	const opened = [];
	const events = [];
	const frame = createShadowFrame(container, {
		inProcess: true,
		connectWebSocket: (url, _protos, _hdrs, onopen, onmessage, onclose) => {
			const rec = {
				url,
				onopen,
				onmessage,
				onclose,
				sent: [],
				closed: false,
			};
			opened.push(rec);
			if (url.includes('sync-close')) {
				onclose(1006, 'immediate failure');
			}
			return [
				(data) => rec.sent.push(data),
				() => {
					rec.closed = true;
				},
			];
		},
	});
	try {
		const sockets = new Map();
		const sendEv = (ev) => events.push(ev);

		// 1. Open wsId=7, replace it with a second socket, then fire stale callbacks on the first.
		frame.handleWsCommand(
			{ op: 'ws_open', wsId: 7, url: 'wss://example.test/old' },
			sockets,
			sendEv,
		);
		assert.equal(sockets.size, 1);
		const firstEntry = sockets.get(7);

		frame.handleWsCommand(
			{ op: 'ws_open', wsId: 7, url: 'wss://example.test/new' },
			sockets,
			sendEv,
		);
		assert.equal(opened[0].closed, true);
		assert.equal(sockets.size, 1);
		const secondEntry = sockets.get(7);
		assert.notEqual(secondEntry, firstEntry);

		// Stale callbacks from the replaced socket must not emit events or evict the new socket.
		opened[0].onmessage('stale-msg');
		opened[0].onclose(1000, 'late-close');
		assert.equal(events.length, 0);
		assert.equal(sockets.get(7), secondEntry);

		// Callbacks from the active replacement socket still deliver normally.
		opened[1].onmessage('fresh-msg');
		assert.equal(events.length, 1);
		assert.equal(events[0].type, 'message');
		assert.equal(events[0].data, 'fresh-msg');

		// 2. Synchronous onclose during connectWebSocket must not leak into sockets.
		events.length = 0;
		frame.handleWsCommand(
			{ op: 'ws_open', wsId: 8, url: 'wss://example.test/sync-close' },
			sockets,
			sendEv,
		);
		assert.equal(sockets.has(8), false);
		assert.equal(events.length, 1);
		assert.equal(events[0].type, 'close');
		assert.equal(events[0].wsId, 8);
	} finally {
		frame.dispose();
	}
});
