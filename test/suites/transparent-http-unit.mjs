// Wisp v2 extension 0xE5 transparent HTTP/S transport unit tests:
// - 0xE5 INFO negotiation (version=1, flags=0x03)
// - CONNECT stream_type=0x04 only for configured transparentDomains
// - non-matching domains and WebSockets stay on base E2E transport
// - binary TLV framing (REQ_HEAD, REQ_BODY, REQ_END, RESP_HEAD, RESP_BODY,
//   RESP_END, ERROR), multi-chunk TLV reassembly, multi-value headers,
//   gzip decompression, and AbortSignal cancellation
// - clean fallback to base transport on CLOSE 0x48 or missing 0xE5
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { done, ok, OUT } from '../lib.mjs';

let esbuild;
try {
	esbuild = await import('esbuild');
} catch {
	console.log('SKIP transparent-http-unit: esbuild is not installed');
	process.exit(0);
}

const root = fileURLToPath(new URL('../../', import.meta.url));
mkdirSync(OUT, { recursive: true });
const entry = `${OUT}transparent-http-unit-entry.mjs`;
writeFileSync(
	entry,
	`export { default as TransparentHttpTransport, compileDomainMatcher, encodeReqHead, encodeTlvFrame, parseRespHead, TlvDecoder } from ${JSON.stringify(`${root}src/transport/transparentHttp.ts`)};
`,
);
const bundle = `${OUT}transparent-http-unit.mjs`;
await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	platform: 'node',
	format: 'esm',
	outfile: bundle,
	logLevel: 'silent',
});
const { TransparentHttpTransport, compileDomainMatcher } = await import(
	`${bundle}?${Date.now()}`
);

// Wisp v2 + TLV helpers for the mock relay
const WISP_CONNECT = 0x01;
const WISP_DATA = 0x02;
const WISP_CONTINUE = 0x03;
const WISP_CLOSE = 0x04;
const WISP_INFO = 0x05;
const STREAM_HTTP = 0x04;
const EXT_THTTP = 0xe5;
const TLV_REQ_HEAD = 0x01;
const TLV_REQ_BODY = 0x02;
const TLV_REQ_END = 0x03;
const TLV_RESP_HEAD = 0x11;
const TLV_RESP_BODY = 0x12;
const TLV_RESP_END = 0x13;
const TLV_ERROR = 0x14;
const CLOSE_VOLUNTARY = 0x02;
const CLOSE_BLOCKED = 0x48;

function wispPacket(type, streamId, payload = Buffer.alloc(0)) {
	const out = Buffer.alloc(5 + payload.length);
	out[0] = type;
	out.writeUInt32LE(streamId, 1);
	payload.copy(out, 5);
	return out;
}

function serverInfoPacket(offerThttp) {
	if (!offerThttp) {
		return wispPacket(WISP_INFO, 0, Buffer.from([2, 0]));
	}
	// major=2, minor=0, ext 0xE5 len=2 [ver=1, flags=0x03]
	return wispPacket(
		WISP_INFO,
		0,
		Buffer.from([2, 0, EXT_THTTP, 2, 0, 0, 0, 1, 0x03]),
	);
}

function tlv(type, payload = Buffer.alloc(0)) {
	const head = Buffer.alloc(5);
	head[0] = type;
	head.writeUInt32LE(payload.length, 1);
	return Buffer.concat([head, payload]);
}

function respHead(status, proto, headers = [], flags = 0) {
	const pb = Buffer.from(proto, 'utf8');
	const parts = [Buffer.alloc(4)];
	parts[0][0] = flags;
	parts[0].writeUInt16LE(status, 1);
	parts[0][3] = pb.length;
	parts.push(pb);
	const hc = Buffer.alloc(2);
	hc.writeUInt16LE(headers.length, 0);
	parts.push(hc);
	for (const [k, v] of headers) {
		const kb = Buffer.from(k, 'utf8');
		const vb = Buffer.from(v, 'utf8');
		const nl = Buffer.alloc(2);
		nl.writeUInt16LE(kb.length, 0);
		const vl = Buffer.alloc(2);
		vl.writeUInt16LE(vb.length, 0);
		parts.push(nl, kb, vl, vb);
	}
	return tlv(TLV_RESP_HEAD, Buffer.concat(parts));
}

function errorFrame(status, msg) {
	const mb = Buffer.from(msg, 'utf8');
	const head = Buffer.alloc(4);
	head.writeUInt16LE(status, 0);
	head.writeUInt16LE(mb.length, 2);
	return tlv(TLV_ERROR, Buffer.concat([head, mb]));
}

function parseReqHead(payload) {
	let off = 0;
	const flags = payload[off++];
	const mlen = payload[off++];
	const method = payload.subarray(off, off + mlen).toString('utf8');
	off += mlen;
	const plen = payload.readUInt16LE(off);
	off += 2;
	const path = payload.subarray(off, off + plen).toString('utf8');
	off += plen;
	const hc = payload.readUInt16LE(off);
	off += 2;
	const headers = [];
	for (let i = 0; i < hc; i++) {
		const nl = payload.readUInt16LE(off);
		off += 2;
		const name = payload.subarray(off, off + nl).toString('utf8');
		off += nl;
		const vl = payload.readUInt16LE(off);
		off += 2;
		const val = payload.subarray(off, off + vl).toString('utf8');
		off += vl;
		headers.push([name, val]);
	}
	return { flags, method, path, headers };
}

async function startMockRelay({
	offerThttp = true,
	allowHosts = null,
	onStream,
}) {
	const server = createServer();
	const wss = new WebSocketServer({
		server,
		handleProtocols: (protocols) =>
			protocols.has('wisp-v2') ? 'wisp-v2' : false,
	});
	const stats = {
		connections: 0,
		clientInfoExt: null,
		connects: [],
		closes: [],
	};
	wss.on('connection', (ws) => {
		stats.connections++;
		ws.send(serverInfoPacket(offerThttp));
		const cont = Buffer.alloc(4);
		cont.writeUInt32LE(128, 0);
		ws.send(wispPacket(WISP_CONTINUE, 0, cont));

		const streams = new Map();
		ws.on('message', (raw) => {
			const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
			const type = buf[0];
			const streamId = buf.readUInt32LE(1);
			const payload = buf.subarray(5);

			if (type === WISP_INFO) {
				let off = 2;
				while (off + 5 <= payload.length) {
					const id = payload[off];
					const len = payload.readUInt32LE(off + 1);
					if (id === EXT_THTTP) {
						stats.clientInfoExt = [...payload.subarray(off + 5, off + 5 + len)];
					}
					off += 5 + len;
				}
				return;
			}

			if (type === WISP_CONNECT) {
				const stype = payload[0];
				const port = payload.readUInt16LE(1);
				const host = payload.subarray(3).toString('utf8');
				stats.connects.push({ streamId, stype, port, host });
				if (allowHosts && !allowHosts.has(host)) {
					ws.send(
						wispPacket(WISP_CLOSE, streamId, Buffer.from([CLOSE_BLOCKED])),
					);
					return;
				}
				streams.set(streamId, {
					streamId,
					host,
					port,
					buf: Buffer.alloc(0),
					head: null,
					bodyChunks: [],
				});
				return;
			}

			if (type === WISP_CLOSE) {
				stats.closes.push({ streamId, reason: payload[0] });
				streams.delete(streamId);
				return;
			}

			if (type === WISP_DATA) {
				const st = streams.get(streamId);
				if (!st) return;
				st.buf = Buffer.concat([st.buf, payload]);
				while (st.buf.length >= 5) {
					const ftype = st.buf[0];
					const flen = st.buf.readUInt32LE(1);
					if (st.buf.length < 5 + flen) break;
					const fpay = st.buf.subarray(5, 5 + flen);
					st.buf = st.buf.subarray(5 + flen);
					if (ftype === TLV_REQ_HEAD) {
						st.head = parseReqHead(fpay);
						if (st.head.flags & 0x02) {
							onStream(ws, st);
						}
					} else if (ftype === TLV_REQ_BODY) {
						st.bodyChunks.push(Buffer.from(fpay));
					} else if (ftype === TLV_REQ_END) {
						onStream(ws, st);
					}
				}
			}
		});
	});
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const port = server.address().port;
	return {
		url: `ws://127.0.0.1:${port}/`,
		stats,
		close: () =>
			new Promise((r) => {
				wss.close();
				server.close(r);
			}),
	};
}

function makeFakeBase() {
	const calls = { requests: [], connects: [] };
	const base = {
		ready: true,
		fieldSupport: {
			priority: true,
			httpVersion: true,
			acceptEncoding: 'gzip, deflate, br, zstd',
		},
		async init() {},
		async request(remote, method, body, headers) {
			let text = '';
			if (body instanceof ReadableStream) {
				text = await new Response(body).text();
			} else if (body instanceof Uint8Array) {
				text = Buffer.from(body).toString('utf8');
			} else if (typeof body === 'string') {
				text = body;
			}
			calls.requests.push({ url: remote.href, method, body: text, headers });
			return {
				status: 200,
				statusText: 'OK',
				headers: [['x-via', 'base-e2e']],
				body: new Response(`base:${remote.hostname}:${text}`).body,
			};
		},
		connect(url, protocols, requestHeaders, onopen) {
			calls.connects.push({ url: url.href, protocols, requestHeaders });
			onopen('', '');
			return [() => {}, () => {}];
		},
	};
	return { base, calls };
}

// 1. Domain matcher tests
{
	const match = compileDomainMatcher([
		'*.rev.iq',
		'exact.ads.test',
		'  .sub.only.test. ',
	]);
	ok(match('cdn.rev.iq'), '*.rev.iq matches subdomain');
	ok(match('a.b.rev.iq'), '*.rev.iq matches nested subdomain');
	ok(!match('rev.iq'), '*.rev.iq does not match apex');
	ok(!match('notrev.iq'), '*.rev.iq requires label boundary');
	ok(
		match('EXACT.ADS.TEST.'),
		'exact match is case-insensitive and ignores trailing dot',
	);
	ok(!match('sub.exact.ads.test'), 'exact pattern does not match subdomain');
	ok(match('x.sub.only.test'), '.sub.only.test matches subdomain');
	ok(!match('sub.only.test'), '.sub.only.test does not match apex');
}

// 2. Full 0xE5 flow: GET, POST, split TLV, multi-value headers, gzip, ERROR, 0x48 fallback, abort
{
	const relay = await startMockRelay({
		offerThttp: true,
		allowHosts: new Set(['cdn.rev.iq', 'exact.ads.test']),
		onStream(ws, st) {
			const { streamId, head, bodyChunks } = st;
			if (head.path === '/get-split') {
				const hdr = respHead(
					200,
					'h3',
					[
						['content-type', 'text/plain'],
						['set-cookie', 'a=1; Path=/'],
						['set-cookie', 'b=2; Path=/'],
					],
					0,
				);
				const body1 = tlv(TLV_RESP_BODY, Buffer.from('hello '));
				const body2 = tlv(TLV_RESP_BODY, Buffer.from('transparent!'));
				const end = tlv(TLV_RESP_END);
				// Intentionally split across awkward byte boundaries
				const combined = Buffer.concat([hdr, body1, body2, end]);
				ws.send(wispPacket(WISP_DATA, streamId, combined.subarray(0, 7)));
				ws.send(wispPacket(WISP_DATA, streamId, combined.subarray(7, 41)));
				ws.send(wispPacket(WISP_DATA, streamId, combined.subarray(41)));
				ws.send(
					wispPacket(WISP_CLOSE, streamId, Buffer.from([CLOSE_VOLUNTARY])),
				);
				return;
			}
			if (head.path === '/post-echo') {
				const received = Buffer.concat(bodyChunks).toString('utf8');
				const payload = JSON.stringify({
					method: head.method,
					flags: head.flags,
					body: received,
				});
				const out = Buffer.concat([
					respHead(201, 'h2', [['content-type', 'application/json']], 0),
					tlv(TLV_RESP_BODY, Buffer.from(payload)),
					tlv(TLV_RESP_END),
				]);
				ws.send(wispPacket(WISP_DATA, streamId, out));
				ws.send(
					wispPacket(WISP_CLOSE, streamId, Buffer.from([CLOSE_VOLUNTARY])),
				);
				return;
			}
			if (head.path === '/gzip') {
				const compressed = gzipSync(Buffer.from('compressed-ok'));
				const out = Buffer.concat([
					respHead(
						200,
						'http/1.1',
						[
							['content-type', 'text/plain'],
							['content-encoding', 'gzip'],
						],
						0,
					),
					tlv(TLV_RESP_BODY, compressed),
					tlv(TLV_RESP_END),
				]);
				ws.send(wispPacket(WISP_DATA, streamId, out));
				ws.send(
					wispPacket(WISP_CLOSE, streamId, Buffer.from([CLOSE_VOLUNTARY])),
				);
				return;
			}
			if (head.path === '/hb-204') {
				ws.send(wispPacket(WISP_DATA, streamId, respHead(204, 'h2', [], 0)));
				return;
			}
			if (head.path === '/close-prehead') {
				ws.send(wispPacket(WISP_CLOSE, streamId, Buffer.from([0x42])));
				return;
			}
			if (head.path === '/policy-deny') {
				ws.send(
					wispPacket(WISP_DATA, streamId, errorFrame(403, 'denied by policy')),
				);
				ws.send(wispPacket(WISP_CLOSE, streamId, Buffer.from([CLOSE_BLOCKED])));
				return;
			}
			if (head.path === '/hang') {
				// Leave open until client aborts
			}
		},
	});

	const { base, calls } = makeFakeBase();
	const transport = new TransparentHttpTransport(base, {
		wisp: relay.url,
		domains: ['*.rev.iq', 'exact.ads.test', 'unlisted-on-server.test'],
	});

	// Non-matching domain stays strictly on base E2E transport (no 0xE5 socket opened yet!)
	const normalRes = await transport.request(
		new URL('https://example.com/page'),
		'GET',
		null,
		[['accept', '*/*']],
		undefined,
	);
	ok(
		(await new Response(normalRes.body).text()) === 'base:example.com:',
		'non-transparent domain uses base E2E transport',
	);
	ok(
		relay.stats.connections === 0,
		'0xE5 WebSocket is not opened for normal browsing',
	);

	// WebSocket always uses base E2E transport, even for a transparent domain
	transport.connect(
		new URL('wss://cdn.rev.iq/ws'),
		[],
		[],
		() => {},
		() => {},
		() => {},
		() => {},
	);
	ok(
		calls.connects.length === 1 && relay.stats.connections === 0,
		'WebSocket always stays on base E2E transport',
	);

	// Matching domain GET with split TLV + multi-value headers + h3 proto
	const getRes = await transport.request(
		new URL('https://cdn.rev.iq/get-split'),
		'GET',
		null,
		[['x-test', '1']],
		undefined,
	);
	ok(
		JSON.stringify(relay.stats.clientInfoExt) === JSON.stringify([1, 0x03]),
		'client INFO negotiates 0xE5 with version=1, flags=0x03',
	);
	ok(
		relay.stats.connects[0].stype === STREAM_HTTP &&
			relay.stats.connects[0].port === 443 &&
			relay.stats.connects[0].host === 'cdn.rev.iq',
		'CONNECT uses stream_type=0x04, port=443, host=cdn.rev.iq',
	);
	ok(getRes.status === 200, 'GET status is 200');
	ok(getRes.httpVersion === '3', 'h3 proto maps to httpVersion 3');
	ok(
		getRes.headers.filter(([k]) => k === 'set-cookie').length === 2,
		'multi-value Set-Cookie headers preserved',
	);
	ok(
		(await new Response(getRes.body).text()) === 'hello transparent!',
		'split TLV frames reassembled into body',
	);

	// Matching domain POST with body
	const postRes = await transport.request(
		new URL('https://exact.ads.test/post-echo'),
		'POST',
		'payload-123',
		[['content-type', 'text/plain']],
		undefined,
	);
	const postJson = JSON.parse(await new Response(postRes.body).text());
	ok(
		postRes.status === 201 &&
			postRes.httpVersion === '2' &&
			postJson.method === 'POST' &&
			postJson.flags === 0x01 &&
			postJson.body === 'payload-123',
		'POST sends REQ_HEAD(flags=0x01) + REQ_BODY + REQ_END and maps h2',
	);

	// Gzip decompression
	const gzRes = await transport.request(
		new URL('https://cdn.rev.iq/gzip'),
		'GET',
		null,
		[],
		undefined,
	);
	ok(
		(await new Response(gzRes.body).text()) === 'compressed-ok',
		'gzip response body is decompressed transparently',
	);

	// HTTP 204 No Content resolves immediately with null body (even without RESP_END)
	const hbRes = await transport.request(
		new URL('https://cdn.rev.iq/hb-204'),
		'POST',
		'{"bids":[]}',
		[['content-type', 'application/json']],
		undefined,
	);
	ok(
		hbRes.status === 204 && hbRes.body === null,
		'HTTP 204 No Content resolves with null body without hanging on RESP_END',
	);

	// Pre-head non-0x48 WISP_CLOSE falls back cleanly to base transport
	const preCloseRes = await transport.request(
		new URL('https://cdn.rev.iq/close-prehead'),
		'POST',
		'retry-me',
		[],
		undefined,
	);
	ok(
		(await new Response(preCloseRes.body).text()) ===
			'base:cdn.rev.iq:retry-me',
		'pre-head non-0x48 WISP_CLOSE falls back cleanly to base transport',
	);

	// 0x14 ERROR rejects without falling back to base
	const baseCountBeforeErr = calls.requests.length;
	let errMessage = '';
	try {
		await transport.request(
			new URL('https://cdn.rev.iq/policy-deny'),
			'GET',
			null,
			[],
			undefined,
		);
	} catch (err) {
		errMessage = err.message;
	}
	ok(
		errMessage.includes('403') &&
			errMessage.includes('denied by policy') &&
			calls.requests.length === baseCountBeforeErr,
		'0x14 ERROR rejects directly without base fallback',
	);

	// CLOSE 0x48 (host not allowlisted on server) falls back cleanly to base with body intact
	const fbRes = await transport.request(
		new URL('https://unlisted-on-server.test/fb'),
		'POST',
		'keep-me',
		[],
		undefined,
	);
	ok(
		(await new Response(fbRes.body).text()) ===
			'base:unlisted-on-server.test:keep-me',
		'CLOSE 0x48 falls back cleanly to base transport with body preserved',
	);

	// AbortSignal sends CLOSE 0x02 and rejects
	const ac = new AbortController();
	const closesBefore = relay.stats.closes.length;
	const hangPromise = transport.request(
		new URL('https://cdn.rev.iq/hang'),
		'GET',
		null,
		[],
		ac.signal,
	);
	setTimeout(() => ac.abort(new Error('cancelled')), 30);
	let aborted = false;
	try {
		await hangPromise;
	} catch (err) {
		aborted = err.message === 'cancelled';
	}
	await new Promise((r) => setTimeout(r, 40));
	ok(
		aborted &&
			relay.stats.closes.length > closesBefore &&
			relay.stats.closes.at(-1).reason === CLOSE_VOLUNTARY,
		'AbortSignal sends CLOSE 0x02 and rejects',
	);

	transport.close();
	await relay.close();
}

// 3. Relay without 0xE5 advertised falls back cleanly to base
{
	const relay = await startMockRelay({
		offerThttp: false,
		onStream() {},
	});
	const { base, calls } = makeFakeBase();
	const transport = new TransparentHttpTransport(base, {
		wisp: relay.url,
		domains: ['*.rev.iq'],
	});
	const res = await transport.request(
		new URL('https://cdn.rev.iq/fallback'),
		'GET',
		null,
		[],
		undefined,
	);
	ok(
		(await new Response(res.body).text()) === 'base:cdn.rev.iq:' &&
			calls.requests.length === 1 &&
			relay.stats.connects.length === 0,
		'relay without 0xE5 falls back cleanly to base without opening 0x04 stream',
	);
	transport.close();
	await relay.close();
}

done();
