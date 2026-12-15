// Compatibility and integration suite for the built-in @sysce/stomp/holywisp
// transport (dist/holywisp.mjs) and DirectLoader({ wisp }) integration:
// verifies HTTP GET/POST, automatic WebTransport -> WebSocket fallback,
// Safari/iOS/Android WebView compatibility (no WebTransport, no SharedWorker,
// no SharedArrayBuffer / COOP / COEP), lazy fallback delegation, and zero-SW
// DirectLoader({ wisp }) mounting against a real holyWisp server.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { holyWisp } from 'holywisp';
import { done, launch, ok } from '../lib.mjs';

const DIST_HOLYWISP = fileURLToPath(
	new URL('../../dist/holywisp.mjs', import.meta.url),
);
const DIST_DIRECT = fileURLToPath(
	new URL('../../dist/direct.mjs', import.meta.url),
);
const DIST_WASM = fileURLToPath(
	new URL('../../dist/core.wasm', import.meta.url),
);

const holywispJs = readFileSync(DIST_HOLYWISP);
const directJs = readFileSync(DIST_DIRECT);
const coreWasm = readFileSync(DIST_WASM);

// 1. Upstream HTTP target server
const upstream = createServer((req, res) => {
	const u = new URL(req.url, 'http://127.0.0.1');
	if (u.pathname === '/echo') {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			const body = Buffer.concat(chunks).toString('utf8');
			res.writeHead(200, {
				'content-type': 'application/json',
				'x-upstream': 'ok',
			});
			res.end(
				JSON.stringify({
					method: req.method,
					path: u.pathname,
					body,
					custom: req.headers['x-test-hdr'] ?? null,
				}),
			);
		});
		return;
	}
	if (u.pathname === '/page.html') {
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(
			`<!doctype html><html><body><h1 id="title">holywisp-direct-ok</h1><script>document.getElementById('title').dataset.ran='yes';</script></body></html>`,
		);
		return;
	}
	res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
	res.end('hello-from-holywisp');
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const upstreamPort = upstream.address().port;

// 2. Real holyWisp server
const wisp = new holyWisp({
	port: 0,
	allowDirectIP: true,
	allowLoopbackIPs: true,
	allowPrivateIPs: true,
	floodProtection: { enabled: false },
	logLevel: 'error',
});
await wisp.start(1);

// 3. Host page serving dist/holywisp.mjs, dist/direct.mjs, dist/core.wasm + /wisp/
const host = createServer((req, res) => {
	const path = new URL(req.url, 'http://127.0.0.1').pathname;
	if (path === '/holywisp.mjs') {
		res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
		res.end(holywispJs);
		return;
	}
	if (path === '/direct.mjs') {
		res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
		res.end(directJs);
		return;
	}
	if (path === '/core.wasm') {
		res.writeHead(200, { 'content-type': 'application/wasm' });
		res.end(coreWasm);
		return;
	}
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
	res.end('<!doctype html><html><body><div id="mount"></div></body></html>');
});
host.on('upgrade', (req, socket, head) => {
	if (req.url?.startsWith('/wisp/')) {
		wisp.route(req, socket, head);
	} else {
		socket.destroy();
	}
});
await new Promise((r) => host.listen(0, '127.0.0.1', r));
const hostPort = host.address().port;
const hostUrl = `http://127.0.0.1:${hostPort}/`;
const wispUrl = `ws://127.0.0.1:${hostPort}/wisp/`;

const browser = await launch();
const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.stack || e.message));

try {
	await page.goto(hostUrl);

	const res = await page.evaluate(
		async ({ wispUrl, upstreamPort }) => {
			const { default: HolyWispTransport } = await import('/holywisp.mjs');
			const { createDirectLoader } = await import('/direct.mjs');

			// 1. Default HolyWispTransport GET + POST
			const t1 = new HolyWispTransport({ wisp: wispUrl, webTransport: true });
			await t1.init();
			const getRes = await t1.request(
				new URL(`http://127.0.0.1:${upstreamPort}/hello`),
				'GET',
				null,
				[],
				undefined,
			);
			const getBody = await new Response(getRes.body).text();
			const postRes = await t1.request(
				new URL(`http://127.0.0.1:${upstreamPort}/echo`),
				'POST',
				'ping-body',
				[['x-test-hdr', 'stomp-v2']],
				undefined,
			);
			const postJson = JSON.parse(await new Response(postRes.body).text());
			const fieldHttpVersion = t1.fieldSupport?.httpVersion === true;
			t1.close();

			// 2. Safari / iOS / restricted WebView simulation: no WebTransport,
			// no SharedWorker, no SharedArrayBuffer, non-COOP/COEP
			const origWT = globalThis.WebTransport;
			const origSW = globalThis.SharedWorker;
			try {
				Object.defineProperty(globalThis, 'WebTransport', {
					value: undefined,
					configurable: true,
				});
				Object.defineProperty(globalThis, 'SharedWorker', {
					value: undefined,
					configurable: true,
				});
			} catch {
				// non-configurable in some engines
			}
			const tCompat = new HolyWispTransport({
				wisp: wispUrl,
				webTransport: true,
			});
			await tCompat.init();
			const compatRes = await tCompat.request(
				new URL(`http://127.0.0.1:${upstreamPort}/compat`),
				'GET',
				null,
				[],
				undefined,
			);
			const compatBody = await new Response(compatRes.body).text();
			tCompat.close();

			// Restore globals
			try {
				Object.defineProperty(globalThis, 'WebTransport', {
					value: origWT,
					configurable: true,
				});
				Object.defineProperty(globalThis, 'SharedWorker', {
					value: origSW,
					configurable: true,
				});
			} catch {
				// ignore
			}

			// 3. Lazy fallback delegation for wss:// and non-0xE5 https://
			let fallbackRequests = 0;
			let fallbackWs = 0;
			const mockFallback = {
				ready: true,
				async init() {},
				meta() {
					return {};
				},
				async request() {
					fallbackRequests++;
					return {
						body: new TextEncoder().encode('from-fallback').buffer,
						headers: [['content-type', 'text/plain']],
						status: 200,
						statusText: 'OK',
					};
				},
				connect(_url, _protocols, _headers, onopen, _onmessage, onclose) {
					fallbackWs++;
					queueMicrotask(() => {
						onopen('chat', '');
						onclose(1000, 'done');
					});
					return [() => {}, () => {}];
				},
			};
			const tFb = new HolyWispTransport({
				wisp: wispUrl,
				transparentDomains: [],
				fallback: mockFallback,
			});
			await tFb.init();
			// Plain HTTP should NOT hit fallback
			await tFb.request(
				new URL(`http://127.0.0.1:${upstreamPort}/plain`),
				'GET',
				null,
				[],
				undefined,
			);
			const fallbackAfterPlain = fallbackRequests;
			// HTTPS with empty transparentDomains MUST delegate to fallback
			const httpsRes = await tFb.request(
				new URL('https://example.test/secure'),
				'GET',
				null,
				[],
				undefined,
			);
			const httpsBody = await new Response(httpsRes.body).text();
			// wss:// MUST delegate to fallback
			const wsOpened = await new Promise((resolve) => {
				tFb.connect(
					new URL('wss://example.test/ws'),
					['chat'],
					[],
					(proto) => resolve(proto),
					() => {},
					() => {},
					() => resolve('error'),
				);
			});
			tFb.close();

			// 4. DirectLoader({ wisp }) zero-SW integration
			const loader = await createDirectLoader({
				wisp: wispUrl,
				wasm: '/core.wasm',
				obfuscateDom: false,
			});
			const iframe = document.createElement('iframe');
			document.getElementById('mount').appendChild(iframe);
			await loader.mount(iframe, `http://127.0.0.1:${upstreamPort}/page.html`);
			const titleText =
				iframe.contentDocument?.getElementById('title')?.textContent ?? null;
			const scriptRan =
				iframe.contentDocument?.getElementById('title')?.dataset?.ran ?? null;
			loader.dispose();

			return {
				getStatus: getRes.status,
				getBody,
				postStatus: postRes.status,
				postJson,
				fieldHttpVersion,
				compatStatus: compatRes.status,
				compatBody,
				crossOriginIsolated: globalThis.crossOriginIsolated,
				fallbackAfterPlain,
				fallbackRequests,
				httpsBody,
				fallbackWs,
				wsOpened,
				titleText,
				scriptRan,
			};
		},
		{ wispUrl, upstreamPort },
	);

	ok('no page errors', pageErrors.length === 0, pageErrors);
	ok('GET over built-in HolyWispTransport returns 200', res.getStatus === 200);
	ok('GET body matches', res.getBody === 'hello-from-holywisp', res.getBody);
	ok(
		'POST over built-in HolyWispTransport returns 200',
		res.postStatus === 200,
	);
	ok(
		'POST echoes method, body, and custom header',
		res.postJson.method === 'POST' &&
			res.postJson.body === 'ping-body' &&
			res.postJson.custom === 'stomp-v2',
		res.postJson,
	);
	ok('fieldSupport.httpVersion is true', res.fieldHttpVersion);
	ok(
		'Safari/iOS/WebView fallback (no WebTransport, no SharedWorker, no COOP/COEP) succeeds',
		res.compatStatus === 200 &&
			res.compatBody === 'hello-from-holywisp' &&
			res.crossOriginIsolated === false,
		res,
	);
	ok('plain HTTP does not invoke fallback', res.fallbackAfterPlain === 0);
	ok(
		'HTTPS without 0xE5 delegates to fallback',
		res.fallbackRequests === 1 && res.httpsBody === 'from-fallback',
		res,
	);
	ok(
		'wss:// delegates to fallback',
		res.fallbackWs === 1 && res.wsOpened === 'chat',
		res,
	);
	ok(
		'DirectLoader({ wisp }) mounts HTML and runs rewritten script with zero SW',
		res.titleText === 'holywisp-direct-ok' && res.scriptRan === 'yes',
		res,
	);
} finally {
	await browser.close();
	host.close();
	upstream.close();
	await wisp.stop();
}

done();
