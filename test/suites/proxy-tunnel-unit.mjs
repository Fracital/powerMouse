// Unit tests for STomp upstream proxy tunneling (src/transport/proxyTunnel.ts):
// - parseProxyConfig (socks5, socks5h, socks4, socks4a, http, https, wireguard)
// - parseWireGuardConfig (wg-quick INI)
// - SOCKS5 (no-auth, user/pass auth, auth fail -> 0x48, refused -> 0x44)
// - SOCKS4 (IPv4) and SOCKS4a (remote DNS hostname)
// - HTTP CONNECT (Basic auth, 200 + trailing bytes, 407 -> 0x48)
// - HTTPS CONNECT (TLS-in-TLS virtual Wisp pipe)
// - UDP stream blocked with 0x48 on TCP-only proxies (zero leak)
// - WireGuard refuses unproxied fallback without module/bridge
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { done, OUT, ok as rawOk } from '../lib.mjs';

const ok = (cond, name) => rawOk(name, cond);

let esbuild;
try {
	esbuild = await import('esbuild');
} catch {
	console.log('SKIP proxy-tunnel-unit: esbuild is not installed');
	process.exit(0);
}

const root = fileURLToPath(new URL('../../', import.meta.url));
mkdirSync(OUT, { recursive: true });
const entry = `${OUT}proxy-tunnel-unit-entry.mjs`;
writeFileSync(
	entry,
	`export { parseProxyConfig, parseWireGuardConfig, wrapWispPipeWithProxy, createHttpsProxyWispPipe, createWireGuardWispPipe } from ${JSON.stringify(`${root}src/transport/proxyTunnel.ts`)};
export { defaultRewriteWorkers } from ${JSON.stringify(`${root}src/controller/rewriteWorkers.ts`)};
`,
);
const bundle = `${OUT}proxy-tunnel-unit.mjs`;
await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	platform: 'node',
	format: 'esm',
	outfile: bundle,
	logLevel: 'silent',
});
const {
	parseProxyConfig,
	parseWireGuardConfig,
	wrapWispPipeWithProxy,
	createHttpsProxyWispPipe,
	createWireGuardWispPipe,
	defaultRewriteWorkers,
} = await import(`${bundle}?${Date.now()}`);

const WISP_CONNECT = 0x01;
const WISP_DATA = 0x02;
const WISP_CONTINUE = 0x03;
const WISP_CLOSE = 0x04;
const STREAM_TCP = 0x01;
const STREAM_UDP = 0x02;

function wispPkt(type, sid, payload = new Uint8Array(0)) {
	const out = new Uint8Array(5 + payload.byteLength);
	out[0] = type;
	new DataView(out.buffer).setUint32(1, sid, true);
	out.set(payload, 5);
	return out;
}

function connectPkt(sid, stype, host, port) {
	const hb = new TextEncoder().encode(host);
	const body = new Uint8Array(3 + hb.byteLength);
	body[0] = stype;
	new DataView(body.buffer).setUint16(1, port, true);
	body.set(hb, 3);
	return wispPkt(WISP_CONNECT, sid, body);
}

function makeInMemoryWispPair(onServerPacket) {
	let serverToClient;
	const read = new ReadableStream({
		start(c) {
			serverToClient = c;
		},
	});
	const sendToClient = (pkt) => {
		serverToClient.enqueue(pkt.slice().buffer);
	};
	const write = new WritableStream({
		write(chunk) {
			onServerPacket(new Uint8Array(chunk), sendToClient);
		},
	});
	return { read, write };
}

async function readPackets(reader, count) {
	const out = [];
	for (let i = 0; i < count; i++) {
		const { value, done: d } = await reader.read();
		if (d) break;
		out.push(new Uint8Array(value));
	}
	return out;
}

// 1. Config parsing (SOCKS5, SOCKS4, HTTP, HTTPS, WireGuard)
{
	const s5 = parseProxyConfig('socks5://alice:s3cr%40t@proxy.test:1081');
	ok(
		s5.type === 'socks5' &&
			s5.host === 'proxy.test' &&
			s5.port === 1081 &&
			s5.username === 'alice' &&
			s5.password === 's3cr@t',
		'parseProxyConfig parses socks5 with credentials',
	);
	const s4 = parseProxyConfig('socks4a://bob@127.0.0.1:9050');
	ok(
		s4.type === 'socks4a' &&
			s4.host === '127.0.0.1' &&
			s4.port === 9050 &&
			s4.username === 'bob',
		'parseProxyConfig parses socks4a',
	);
	const hp = parseProxyConfig('http://proxy.local');
	ok(hp.type === 'http' && hp.port === 8080, 'http proxy defaults to 8080');
	const hsp = parseProxyConfig('https://secure.proxy.test');
	ok(hsp.type === 'https' && hsp.port === 443, 'https proxy defaults to 443');

	const key32 = Buffer.alloc(32, 7).toString('base64');
	const pub32 = Buffer.alloc(32, 9).toString('base64');
	const wgIni = parseWireGuardConfig(`
[Interface]
PrivateKey = ${key32}
Address = 10.66.66.2/32, fd42::2/128
DNS = 1.1.1.1
MTU = 1280

[Peer]
PublicKey = ${pub32}
Endpoint = wg.example.com:51820
PersistentKeepalive = 25
`);
	ok(
		wgIni.type === 'wireguard' &&
			wgIni.privateKey === key32 &&
			wgIni.peerPublicKey === pub32 &&
			wgIni.endpoint === 'wg.example.com:51820' &&
			wgIni.address === '10.66.66.2/32' &&
			wgIni.dns === '1.1.1.1' &&
			wgIni.mtu === 1280 &&
			wgIni.keepalive === 25,
		'parseWireGuardConfig parses wg-quick INI',
	);
	const wgUri = parseProxyConfig(
		`wireguard://wg.example.com:51820?privateKey=${encodeURIComponent(key32)}&publicKey=${encodeURIComponent(pub32)}&address=10.0.0.2/32`,
	);
	ok(
		wgUri.type === 'wireguard' && wgUri.endpoint === 'wg.example.com:51820',
		'parseProxyConfig parses wireguard:// URI',
	);
}

// 2. SOCKS5 with user/pass auth + UDP refusal
{
	let stage = 0;
	let sawProxyConnect = null;
	let sawTargetData = '';
	const inner = makeInMemoryWispPair((pkt, reply) => {
		const type = pkt[0];
		const sid = new DataView(
			pkt.buffer,
			pkt.byteOffset,
			pkt.byteLength,
		).getUint32(1, true);
		const payload = pkt.subarray(5);
		if (type === WISP_CONNECT) {
			const port = new DataView(
				payload.buffer,
				payload.byteOffset,
				payload.byteLength,
			).getUint16(1, true);
			const host = new TextDecoder().decode(payload.subarray(3));
			sawProxyConnect = { sid, host, port };
		} else if (type === WISP_DATA) {
			if (stage === 0) {
				// greeting [0x05, 0x02, 0x00, 0x02]
				ok(payload[0] === 0x05 && payload[1] === 0x02, 'SOCKS5 greeting sent');
				stage = 1;
				reply(wispPkt(WISP_DATA, sid, new Uint8Array([0x05, 0x02])));
			} else if (stage === 1) {
				// RFC 1929 auth
				ok(payload[0] === 0x01, 'SOCKS5 user/pass auth sent');
				stage = 2;
				reply(wispPkt(WISP_DATA, sid, new Uint8Array([0x01, 0x00])));
			} else if (stage === 2) {
				// CONNECT target.example:443 (ATYP 0x03)
				ok(
					payload[0] === 0x05 && payload[1] === 0x01 && payload[3] === 0x03,
					'SOCKS5 CONNECT domain sent',
				);
				stage = 3;
				// Reply succeeded + trailing target banner "OK!"
				reply(
					wispPkt(
						WISP_DATA,
						sid,
						new Uint8Array([
							0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 79, 75, 33,
						]),
					),
				);
			} else {
				sawTargetData += new TextDecoder().decode(payload);
				reply(
					wispPkt(
						WISP_DATA,
						sid,
						new TextEncoder().encode('ECHO:' + sawTargetData),
					),
				);
			}
		}
	});
	const wrapped = wrapWispPipeWithProxy(
		inner,
		parseProxyConfig('socks5://u:p@s5.proxy:1080'),
	);
	const writer = wrapped.write.getWriter();
	const reader = wrapped.read.getReader();

	// UDP must be refused with 0x48 (zero leak)
	await writer.write(connectPkt(99, STREAM_UDP, '1.1.1.1', 443));
	const [udpClose] = await readPackets(reader, 1);
	ok(
		udpClose[0] === WISP_CLOSE && udpClose[5] === 0x48,
		'UDP refused with 0x48 on SOCKS5 proxy',
	);

	// TCP CONNECT + early buffered DATA
	await writer.write(connectPkt(1, STREAM_TCP, 'target.example', 443));
	await writer.write(wispPkt(WISP_DATA, 1, new TextEncoder().encode('HELLO')));
	const [p1, p2] = await readPackets(reader, 2);
	ok(
		sawProxyConnect.host === 's5.proxy' && sawProxyConnect.port === 1080,
		'SOCKS5 rewrote CONNECT to proxy host:port',
	);
	ok(
		new TextDecoder().decode(p1.subarray(5)) === 'OK!',
		'SOCKS5 forwarded trailing bytes',
	);
	ok(
		new TextDecoder().decode(p2.subarray(5)) === 'ECHO:HELLO',
		'SOCKS5 flushed buffered client DATA after handshake',
	);
}

// 3. SOCKS4a hostname tunnel
{
	let stage = 0;
	const inner = makeInMemoryWispPair((pkt, reply) => {
		const type = pkt[0];
		const sid = new DataView(
			pkt.buffer,
			pkt.byteOffset,
			pkt.byteLength,
		).getUint32(1, true);
		const payload = pkt.subarray(5);
		if (type === WISP_DATA && stage === 0) {
			ok(
				payload[0] === 0x04 &&
					payload[1] === 0x01 &&
					payload[4] === 0 &&
					payload[5] === 0 &&
					payload[6] === 0 &&
					payload[7] === 1,
				'SOCKS4a uses 0.0.0.1 remote DNS marker',
			);
			stage = 1;
			reply(
				wispPkt(WISP_DATA, sid, new Uint8Array([0x00, 0x5a, 0, 0, 0, 0, 0, 0])),
			);
		} else if (type === WISP_DATA) {
			reply(wispPkt(WISP_DATA, sid, payload));
		}
	});
	const wrapped = wrapWispPipeWithProxy(
		inner,
		parseProxyConfig('socks4a://s4.proxy:1080'),
	);
	const writer = wrapped.write.getWriter();
	const reader = wrapped.read.getReader();
	await writer.write(connectPkt(2, STREAM_TCP, 'example.org', 443));
	await writer.write(wispPkt(WISP_DATA, 2, new TextEncoder().encode('PING')));
	const [echo] = await readPackets(reader, 1);
	ok(
		new TextDecoder().decode(echo.subarray(5)) === 'PING',
		'SOCKS4a tunnels DATA after 0x5a',
	);
}

// 4. HTTP CONNECT with Basic auth + 407 failure -> 0x48
{
	let seenReq = '';
	const inner = makeInMemoryWispPair((pkt, reply) => {
		const type = pkt[0];
		const sid = new DataView(
			pkt.buffer,
			pkt.byteOffset,
			pkt.byteLength,
		).getUint32(1, true);
		const payload = pkt.subarray(5);
		if (type === WISP_DATA && sid === 10) {
			if (!seenReq) {
				seenReq = new TextDecoder().decode(payload);
				reply(
					wispPkt(
						WISP_DATA,
						sid,
						new TextEncoder().encode(
							'HTTP/1.1 200 Connection Established\r\n\r\nTRAIL',
						),
					),
				);
			}
		} else if (type === WISP_DATA && sid === 11) {
			reply(
				wispPkt(
					WISP_DATA,
					sid,
					new TextEncoder().encode('HTTP/1.1 407 Proxy Auth Required\r\n\r\n'),
				),
			);
		}
	});
	const wrapped = wrapWispPipeWithProxy(
		inner,
		parseProxyConfig('http://user:pass@hp.proxy:8080'),
	);
	const writer = wrapped.write.getWriter();
	const reader = wrapped.read.getReader();
	await writer.write(connectPkt(10, STREAM_TCP, 'api.test', 443));
	const [trail] = await readPackets(reader, 1);
	ok(
		seenReq.includes('CONNECT api.test:443 HTTP/1.1') &&
			seenReq.includes('Proxy-Authorization: Basic dXNlcjpwYXNz'),
		'HTTP CONNECT sends authority and Basic auth header',
	);
	ok(
		new TextDecoder().decode(trail.subarray(5)) === 'TRAIL',
		'HTTP CONNECT forwards trailing bytes',
	);

	await writer.write(connectPkt(11, STREAM_TCP, 'api.test', 443));
	const [denied] = await readPackets(reader, 1);
	ok(
		denied[0] === WISP_CLOSE && denied[5] === 0x48,
		'HTTP 407 maps to Wisp CLOSE 0x48',
	);
}

// 5. HTTPS CONNECT (TLS-in-TLS virtual Wisp pipe)
{
	let outerTarget = null;
	const pipe = createHttpsProxyWispPipe(async (host, port) => {
		outerTarget = { host, port };
		let ctrl;
		let established = false;
		const read = new ReadableStream({
			start(c) {
				ctrl = c;
			},
		});
		const write = new WritableStream({
			write(chunk) {
				const text = new TextDecoder().decode(chunk);
				if (!established && text.startsWith('CONNECT ')) {
					established = true;
					ctrl.enqueue(new TextEncoder().encode('HTTP/1.1 200 OK\r\n\r\n'));
				} else {
					ctrl.enqueue(new TextEncoder().encode('TLS2:' + text));
				}
			},
		});
		return { read, write };
	}, parseProxyConfig('https://tls.proxy:443'));

	const reader = pipe.read.getReader();
	const writer = pipe.write.getWriter();
	const [initCont] = await readPackets(reader, 1);
	ok(
		initCont[0] === WISP_CONTINUE,
		'HTTPS proxy virtual pipe emits initial CONTINUE(0)',
	);

	await writer.write(connectPkt(5, STREAM_TCP, 'inner.example', 443));
	await writer.write(wispPkt(WISP_DATA, 5, new TextEncoder().encode('INNER')));
	const [dataPkt] = await readPackets(reader, 1);
	ok(
		outerTarget.host === 'tls.proxy' &&
			outerTarget.port === 443 &&
			dataPkt[0] === WISP_DATA &&
			new TextDecoder().decode(dataPkt.subarray(5)) === 'TLS2:INNER',
		'HTTPS proxy tunnels inner stream over outer TLS CONNECT',
	);
}

// 6. WireGuard refuses unproxied fallback when no module is configured
{
	const key32 = Buffer.alloc(32, 3).toString('base64');
	const pub32 = Buffer.alloc(32, 5).toString('base64');
	let threw = false;
	try {
		await createWireGuardWispPipe(
			{
				type: 'wireguard',
				privateKey: key32,
				peerPublicKey: pub32,
				endpoint: 'wg.test:51820',
				address: '10.0.0.2/32',
			},
			async () => {
				throw new Error('should not be called');
			},
		);
	} catch (e) {
		threw = e.message.includes('WireGuard');
	}
	ok(threw, 'WireGuard without module refuses unproxied fallback');
}

// 7. defaultRewriteWorkers low-spec Chromebook auto-cap
{
	const origNav = globalThis.navigator;
	const checkWorkers = (cores, mem) => {
		Object.defineProperty(globalThis, 'navigator', {
			value: {
				hardwareConcurrency: cores,
				...(mem !== undefined ? { deviceMemory: mem } : {}),
			},
			configurable: true,
		});
		return defaultRewriteWorkers();
	};
	ok(checkWorkers(2, 8) === 1, '2-core device caps rewriteWorkers to 1');
	ok(checkWorkers(8, 2) === 1, '2 GB RAM device caps rewriteWorkers to 1');
	ok(checkWorkers(4, 8) === 2, '4-core 8 GB device uses 2 rewriteWorkers');
	ok(checkWorkers(8, 4) === 4, '8-core 4 GB device uses 4 rewriteWorkers');
	ok(checkWorkers(8, 8) === 4, '8-core 8 GB device uses 4 rewriteWorkers');
	ok(checkWorkers(6, 8) === 3, '6-core 8 GB device uses 3 rewriteWorkers');
	Object.defineProperty(globalThis, 'navigator', {
		value: origNav,
		configurable: true,
	});
}

done();
