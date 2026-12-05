// End-to-end browser + real epoxy WASM + real Wisp tests through real TCP
// SOCKS5 (RFC 1928 + RFC 1929 auth), SOCKS4a, and HTTP CONNECT proxies.
// Verifies traffic genuinely tunnels through each proxy, bad auth fails
// without leaking unproxied, and measures parallel fetch latency.
import net from 'node:net';
import { done, FIXTURE, launch, ok, PORT, PROXY } from '../lib.mjs';

// 1. Real TCP SOCKS5 server with RFC 1929 username/password auth
function startSocks5Server(expectedUser, expectedPass) {
	let connections = 0;
	let authFailures = 0;
	const server = net.createServer((client) => {
		let stage = 'greeting';
		let buf = Buffer.alloc(0);
		let upstream = null;
		const onData = (chunk) => {
			if (upstream) {
				upstream.write(chunk);
				return;
			}
			buf = Buffer.concat([buf, chunk]);
			if (stage === 'greeting') {
				if (buf.length < 2) return;
				const n = buf[1];
				if (buf.length < 2 + n) return;
				const methods = [...buf.subarray(2, 2 + n)];
				buf = buf.subarray(2 + n);
				if (methods.includes(0x02)) {
					stage = 'auth';
					client.write(Buffer.from([0x05, 0x02]));
				} else {
					authFailures++;
					client.end(Buffer.from([0x05, 0xff]));
				}
			} else if (stage === 'auth') {
				if (buf.length < 2) return;
				const ulen = buf[1];
				if (buf.length < 2 + ulen + 1) return;
				const user = buf.subarray(2, 2 + ulen).toString('utf8');
				const plen = buf[2 + ulen];
				if (buf.length < 3 + ulen + plen) return;
				const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
				buf = buf.subarray(3 + ulen + plen);
				if (user === expectedUser && pass === expectedPass) {
					stage = 'connect';
					client.write(Buffer.from([0x01, 0x00]));
				} else {
					authFailures++;
					client.end(Buffer.from([0x01, 0x01]));
				}
			} else if (stage === 'connect') {
				if (buf.length < 4) return;
				const atyp = buf[3];
				let host;
				let off;
				if (atyp === 0x01) {
					if (buf.length < 10) return;
					host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
					off = 8;
				} else if (atyp === 0x03) {
					if (buf.length < 5) return;
					const len = buf[4];
					if (buf.length < 5 + len + 2) return;
					host = buf.subarray(5, 5 + len).toString('utf8');
					off = 5 + len;
				} else {
					client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
					return;
				}
				const port = buf.readUInt16BE(off);
				const rest = buf.subarray(off + 2);
				buf = Buffer.alloc(0);
				connections++;
				upstream = net.connect(port, host, () => {
					client.write(
						Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]),
					);
					if (rest.length) upstream.write(rest);
				});
				upstream.on('data', (d) => client.write(d));
				upstream.on('end', () => client.end());
				upstream.on('error', () => client.destroy());
			}
		};
		client.on('data', onData);
		client.on('end', () => upstream?.end());
		client.on('error', () => upstream?.destroy());
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve({
				port: server.address().port,
				stats: () => ({ connections, authFailures }),
				close: () => new Promise((r) => server.close(r)),
			});
		});
	});
}

// 2. Real TCP SOCKS4/4a server
function startSocks4Server() {
	let connections = 0;
	const server = net.createServer((client) => {
		let buf = Buffer.alloc(0);
		let upstream = null;
		client.on('data', (chunk) => {
			if (upstream) {
				upstream.write(chunk);
				return;
			}
			buf = Buffer.concat([buf, chunk]);
			if (buf.length < 9) return;
			const port = buf.readUInt16BE(2);
			const ip = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
			const nul1 = buf.indexOf(0x00, 8);
			if (nul1 < 0) return;
			let host = ip;
			let nextOff = nul1 + 1;
			if (buf[4] === 0 && buf[5] === 0 && buf[6] === 0 && buf[7] !== 0) {
				const nul2 = buf.indexOf(0x00, nul1 + 1);
				if (nul2 < 0) return;
				host = buf.subarray(nul1 + 1, nul2).toString('utf8');
				nextOff = nul2 + 1;
			}
			const rest = buf.subarray(nextOff);
			buf = Buffer.alloc(0);
			connections++;
			upstream = net.connect(port, host, () => {
				client.write(Buffer.from([0x00, 0x5a, 0, 0, 0, 0, 0, 0]));
				if (rest.length) upstream.write(rest);
			});
			upstream.on('data', (d) => client.write(d));
			upstream.on('end', () => client.end());
			upstream.on('error', () => client.destroy());
		});
		client.on('end', () => upstream?.end());
		client.on('error', () => upstream?.destroy());
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve({
				port: server.address().port,
				stats: () => ({ connections }),
				close: () => new Promise((r) => server.close(r)),
			});
		});
	});
}

// 3. Real TCP HTTP CONNECT server with Basic auth
function startHttpConnectServer(expectedAuth) {
	let connections = 0;
	const server = net.createServer((client) => {
		let buf = Buffer.alloc(0);
		let upstream = null;
		client.on('data', (chunk) => {
			if (upstream) {
				upstream.write(chunk);
				return;
			}
			buf = Buffer.concat([buf, chunk]);
			const end = buf.indexOf('\r\n\r\n');
			if (end < 0) return;
			const head = buf.subarray(0, end).toString('utf8');
			const rest = buf.subarray(end + 4);
			buf = Buffer.alloc(0);
			const lines = head.split('\r\n');
			const m = /^CONNECT\s+([^:\s]+):(\d+)\s+HTTP\/1\.[01]$/i.exec(lines[0]);
			const authLine = lines.find((l) =>
				l.toLowerCase().startsWith('proxy-authorization:'),
			);
			const token = authLine?.split(/\s+Basic\s+/i)[1]?.trim();
			if (!m || token !== expectedAuth) {
				client.end('HTTP/1.1 407 Proxy Auth Required\r\n\r\n');
				return;
			}
			connections++;
			upstream = net.connect(Number(m[2]), m[1], () => {
				client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
				if (rest.length) upstream.write(rest);
			});
			upstream.on('data', (d) => client.write(d));
			upstream.on('end', () => client.end());
			upstream.on('error', () => client.destroy());
		});
		client.on('end', () => upstream?.end());
		client.on('error', () => upstream?.destroy());
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve({
				port: server.address().port,
				stats: () => ({ connections }),
				close: () => new Promise((r) => server.close(r)),
			});
		});
	});
}

const socks5 = await startSocks5Server('stomp', 'secret');
const socks4 = await startSocks4Server();
const httpProxy = await startHttpConnectServer(
	Buffer.from('stomp:secret').toString('base64'),
);

const browser = await launch();
const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.stack || e.message));

await page.goto(`${PROXY}?noadblock`);
await page.waitForFunction(
	() => window.controller && window.controller.isReady,
	null,
	{ timeout: 45000 },
);

const wisp = `ws://127.0.0.1:${PORT}/wisp/`;

async function testProxy(proxyUrl, parallelCount = 6) {
	return page.evaluate(
		async ({ proxyUrl, wisp, fixture, parallelCount }) => {
			const ctrl = new window.StompController({
				serviceworker: window.controller.serviceworker,
				directory: window.controller.directory.pathname,
				codec: 'xor',
				cache: false,
				adblock: false,
				transport: {
					module: '/epoxy/index.mjs',
					options: [{ wisp }],
					proxy: proxyUrl,
				},
			});
			await ctrl.wait();
			const t0 = performance.now();
			const first = await ctrl.transport.request(
				new URL(`${fixture}pages/simple.html`),
				'GET',
				null,
				[],
				undefined,
			);
			const firstMs = Math.round(performance.now() - t0);
			const firstText = await new Response(first.body).text();

			const t1 = performance.now();
			const parallel = await Promise.all(
				Array.from({ length: parallelCount }, (_, i) =>
					ctrl.transport
						.request(
							new URL(`${fixture}pages/simple.html?p=${i}`),
							'GET',
							null,
							[],
							undefined,
						)
						.then((r) => new Response(r.body).text()),
				),
			);
			const parallelMs = Math.round(performance.now() - t1);
			return {
				status: first.status,
				okBody: firstText.includes('<title>'),
				parallelOk: parallel.every((t) => t.includes('<title>')),
				firstMs,
				parallelMs,
			};
		},
		{ proxyUrl, wisp, fixture: FIXTURE, parallelCount },
	);
}

// Test SOCKS5 with auth
const r5 = await testProxy(`socks5://stomp:secret@127.0.0.1:${socks5.port}`);
ok(
	'real epoxy + Wisp tunnels through SOCKS5 with auth',
	r5.status === 200 &&
		r5.okBody &&
		r5.parallelOk &&
		socks5.stats().connections >= 1,
	JSON.stringify({ ...r5, proxy: socks5.stats() }),
);

// Test SOCKS5 bad auth fails cleanly (never leaks unproxied)
const bad5 = await page.evaluate(
	async ({ proxyUrl, wisp, fixture }) => {
		const ctrl = new window.StompController({
			serviceworker: window.controller.serviceworker,
			directory: window.controller.directory.pathname,
			codec: 'xor',
			cache: false,
			adblock: false,
			transport: {
				module: '/epoxy/index.mjs',
				options: [{ wisp }],
				proxy: proxyUrl,
			},
		});
		await ctrl.wait();
		try {
			await ctrl.transport.request(
				new URL(`${fixture}pages/simple.html`),
				'GET',
				null,
				[],
				undefined,
			);
			return false;
		} catch {
			return true;
		}
	},
	{
		proxyUrl: `socks5://wrong:creds@127.0.0.1:${socks5.port}`,
		wisp,
		fixture: FIXTURE,
	},
);
ok(
	'SOCKS5 bad credentials fail cleanly without leaking unproxied',
	bad5 && socks5.stats().authFailures >= 1,
	JSON.stringify({ rejected: bad5, proxy: socks5.stats() }),
);

// Test SOCKS4a
const r4 = await testProxy(`socks4a://127.0.0.1:${socks4.port}`);
ok(
	'real epoxy + Wisp tunnels through SOCKS4a',
	r4.status === 200 &&
		r4.okBody &&
		r4.parallelOk &&
		socks4.stats().connections >= 1,
	JSON.stringify({ ...r4, proxy: socks4.stats() }),
);

// Test HTTP CONNECT with Basic auth
const rh = await testProxy(`http://stomp:secret@127.0.0.1:${httpProxy.port}`);
ok(
	'real epoxy + Wisp tunnels through HTTP CONNECT with Basic auth',
	rh.status === 200 &&
		rh.okBody &&
		rh.parallelOk &&
		httpProxy.stats().connections >= 1,
	JSON.stringify({ ...rh, proxy: httpProxy.stats() }),
);

ok('no page errors', pageErrors.length === 0, pageErrors.join('; '));

await socks5.close();
await socks4.close();
await httpProxy.close();
await done(browser, pageErrors);
