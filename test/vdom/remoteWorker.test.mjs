import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import WebSocket, { WebSocketServer } from 'ws';

let tmpDir;
let rwServer;
let rwClient;
let wire;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-rw-test-'));
	const serverOut = join(tmpDir, 'remoteWorkerServer.mjs');
	const clientOut = join(tmpDir, 'remoteWorkerClient.mjs');
	const wireOut = join(tmpDir, 'WireProtocol.mjs');

	await Promise.all([
		esbuild.build({
			entryPoints: ['src/vdom/remoteWorkerServer.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: serverOut,
			logLevel: 'silent',
		}),
		esbuild.build({
			entryPoints: ['src/vdom/remoteWorkerClient.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: clientOut,
			logLevel: 'silent',
		}),
		esbuild.build({
			entryPoints: ['src/vdom/WireProtocol.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: wireOut,
			logLevel: 'silent',
		}),
	]);

	rwServer = await import(pathToFileURL(serverOut).href);
	rwClient = await import(pathToFileURL(clientOut).href);
	wire = await import(pathToFileURL(wireOut).href);
});

after(() => {
	if (tmpDir) {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

function toArrayBuffer(data) {
	if (data instanceof ArrayBuffer) return data;
	if (ArrayBuffer.isView(data)) {
		const copy = new Uint8Array(data.byteLength);
		copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
		return copy.buffer;
	}
	return null;
}

function waitForFrame(client, predicate, timeoutMs = 5000) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			client.removeEventListener('message', onMsg);
			reject(
				new Error(`Timed out waiting for wire frame after ${timeoutMs}ms`),
			);
		}, timeoutMs);
		const onMsg = (ev) => {
			const buf = toArrayBuffer(ev.data);
			if (!buf) return;
			let decoded;
			try {
				decoded = wire.decodeWireFrame(buf);
			} catch {
				return;
			}
			if (predicate(decoded)) {
				clearTimeout(timer);
				client.removeEventListener('message', onMsg);
				resolve(decoded);
			}
		};
		client.addEventListener('message', onMsg);
	});
}

async function listenServer(server) {
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const addr = server.address();
	return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(server) {
	await new Promise((resolve) => server.close(() => resolve()));
}

test('RemoteSessionStore cookie jar handles HttpOnly, domain, path, and expiry', () => {
	const store = new rwServer.RemoteSessionStore(60_000);
	try {
		const session = store.getOrCreate('session-cookie-test');
		assert.equal(session.id, 'session-cookie-test');

		// Host-only cookie on /app
		session.applySetCookie(
			'https://app.example.test/app/home',
			'theme=dark; Path=/app',
		);
		// HttpOnly cookie should be sent on HTTP requests but hidden from document.cookie
		session.applySetCookie(
			'https://app.example.test/app/home',
			'sid=secret123; Path=/; HttpOnly',
		);
		// Domain cookie visible to subdomains
		session.applySetCookie(
			'https://app.example.test/',
			'shared=yes; Domain=.example.test; Path=/',
		);
		// Secure cookie must not match http://
		session.applySetCookie(
			'https://app.example.test/',
			'tls=only; Secure; Path=/',
		);
		// Expired cookie should be dropped
		session.applySetCookie(
			'https://app.example.test/',
			'old=gone; Path=/; Max-Age=0',
		);

		const reqApp = session.getRequestCookies(
			'https://app.example.test/app/page',
		);
		assert.match(reqApp, /\btheme=dark\b/);
		assert.match(reqApp, /\bsid=secret123\b/);
		assert.match(reqApp, /\bshared=yes\b/);
		assert.match(reqApp, /\btls=only\b/);
		assert.doesNotMatch(reqApp, /\bold=gone\b/);

		const docApp = session.getDocumentCookies(
			'https://app.example.test/app/page',
		);
		assert.match(docApp, /\btheme=dark\b/);
		assert.doesNotMatch(docApp, /\bsid=secret123\b/);
		assert.match(docApp, /\bshared=yes\b/);

		const reqOtherPath = session.getRequestCookies(
			'https://app.example.test/other',
		);
		assert.doesNotMatch(reqOtherPath, /\btheme=dark\b/);
		assert.match(reqOtherPath, /\bsid=secret123\b/);

		const reqSubdomain = session.getRequestCookies(
			'https://sub.example.test/index',
		);
		assert.match(reqSubdomain, /\bshared=yes\b/);
		assert.doesNotMatch(reqSubdomain, /\btheme=dark\b/);
		assert.doesNotMatch(reqSubdomain, /\bsid=secret123\b/);

		const reqInsecure = session.getRequestCookies(
			'http://app.example.test/app/page',
		);
		assert.doesNotMatch(reqInsecure, /\btls=only\b/);

		// Removing an existing cookie via Max-Age=0 deletes it from the jar
		session.applySetCookie(
			'https://app.example.test/app/home',
			'theme=; Path=/app; Max-Age=0',
		);
		assert.doesNotMatch(
			session.getRequestCookies('https://app.example.test/app/page'),
			/\btheme=/,
		);
	} finally {
		store.dispose();
	}
});

test('RemoteSessionStore persists localStorage and sessionStorage per origin', () => {
	const store = new rwServer.RemoteSessionStore(60_000);
	try {
		const session = store.getOrCreate('session-storage-test');
		const originA = 'https://a.example.test';
		const originB = 'https://b.example.test';

		session.setStorageItem('local', originA, 'token', 'alpha');
		session.setStorageItem('local', originA, 'mode', 'compact');
		session.setStorageItem('local', originB, 'token', 'beta');
		session.setStorageItem('session', originA, 'draft', 'hello');

		assert.deepEqual(session.getOriginStorage('local', originA), {
			token: 'alpha',
			mode: 'compact',
		});
		assert.deepEqual(session.getOriginStorage('local', originB), {
			token: 'beta',
		});
		assert.deepEqual(session.getOriginStorage('session', originA), {
			draft: 'hello',
		});

		// Deleting a single key removes only that key
		session.setStorageItem('local', originA, 'mode', null);
		assert.deepEqual(session.getOriginStorage('local', originA), {
			token: 'alpha',
		});

		// Clearing with null key removes the origin map
		session.setStorageItem('session', originA, null, null);
		assert.deepEqual(session.getOriginStorage('session', originA), {});

		// Re-fetching by the same session id returns the persisted state
		const same = store.getOrCreate('session-storage-test');
		assert.deepEqual(same.getOriginStorage('local', originA), {
			token: 'alpha',
		});
	} finally {
		store.dispose();
	}
});

test('RafLoopDetector triggers once per navigation after threshold in window', async () => {
	assert.equal(
		typeof rwServer.RafLoopDetector,
		'function',
		'RafLoopDetector should be exported from src/vdom/remoteWorkerServer.ts',
	);
	const detector = new rwServer.RafLoopDetector(80, 3);
	const tabId = 'tab-raf-1';

	assert.equal(detector.recordRaf(tabId).triggered, false);
	assert.equal(detector.recordRaf(tabId).triggered, false);
	assert.equal(detector.recordRaf(tabId).triggered, true);
	// Should fire only once per navigation
	assert.equal(detector.recordRaf(tabId).triggered, false);

	// Reset allows triggering again on a new navigation
	detector.reset(tabId);
	assert.equal(detector.recordRaf(tabId).triggered, false);
	await new Promise((r) => setTimeout(r, 110)); // outside 80ms window
	assert.equal(detector.recordRaf(tabId).triggered, false);
	assert.equal(detector.recordRaf(tabId).triggered, false);
	assert.equal(detector.recordRaf(tabId).triggered, true);
});

test('ServerWorkerHost spawns workers, relays messages, and terminates cleanly', async () => {
	assert.equal(
		typeof rwServer.ServerWorkerHost,
		'function',
		'ServerWorkerHost should be exported from src/vdom/remoteWorkerServer.ts',
	);
	const replies = [];
	const host = new rwServer.ServerWorkerHost((ev) => {
		replies.push(ev);
	});

	const workerId = 'worker-echo-1';
	const script = `
		self.onmessage = (ev) => {
			self.postMessage({ echoed: ev.data.value * 2, label: ev.data.label });
		};
	`;
	host.spawnWorker(workerId, 'https://example.com/worker.js', script, 'worker');
	host.postToWorker(workerId, { value: 21, label: 'ok' });

	const deadline = Date.now() + 2000;
	while (replies.length === 0 && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 15));
	}
	assert.equal(replies.length, 1);
	assert.equal(replies[0].workerId, workerId);
	assert.equal(replies[0].kind, 'worker');
	assert.deepEqual(replies[0].data, { echoed: 42, label: 'ok' });

	host.terminateWorker(workerId);
	host.postToWorker(workerId, { value: 1, label: 'after-terminate' });
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(replies.length, 1);
});

test('RemoteWorkerServer + RemoteWorkerClient WebSocket round-trip, persistence, and server worker', async () => {
	const seenCookies = [];
	const fixtureServer = createServer((req, res) => {
		seenCookies.push({ url: req.url, cookie: req.headers.cookie || '' });
		if (req.url === '/page') {
			res.writeHead(200, {
				'content-type': 'text/html; charset=utf-8',
				'set-cookie': [
					'rw_sid=server-cookie-ok; Path=/; HttpOnly',
					'rw_pub=visible; Path=/',
				],
			});
			res.end(`<!doctype html>
<html>
<head><title>Remote Fixture</title></head>
<body>
  <main id="app">hello from remote</main>
  <script>
    localStorage.setItem('rw_key', 'persisted-value');
    const el = document.getElementById('app');
    if (el) el.setAttribute('data-cookie', document.cookie);
  </script>
</body>
</html>`);
			return;
		}
		res.writeHead(404);
		res.end('not found');
	});

	const rwHttpServer = createServer((req, res) => {
		res.writeHead(404);
		res.end('not found');
	});
	const wss = new WebSocketServer({ noServer: true });
	const store = rwServer.attachRemoteWorkerServer(wss);
	rwHttpServer.on('upgrade', (req, socket, head) => {
		if ((req.url || '').startsWith('/_rw')) {
			wss.handleUpgrade(req, socket, head, (ws) => {
				wss.emit('connection', ws, req);
			});
		} else {
			socket.destroy();
		}
	});

	const fixtureBase = await listenServer(fixtureServer);
	const rwBase = await listenServer(rwHttpServer);
	const rwWsUrl = rwBase.replace(/^http:/, 'ws:') + '/_rw';
	const sessionId = 'e2e-remote-session-1';
	const fixtureOrigin = new URL(fixtureBase).origin;
	const fixturePageUrl = `${fixtureBase}/page`;

	let client1;
	let client2;
	try {
		client1 = new rwClient.RemoteWorkerClient(rwWsUrl, {
			sessionId,
			WebSocketImpl: WebSocket,
		});

		const mutationsPromise = waitForFrame(
			client1,
			(f) => f.opcode === wire.WIRE_OP.MUTATIONS,
			6000,
		);

		client1.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.INIT, {
				tabId: 'tab-1',
				url: 'about:blank',
				viewport: { width: 1280, height: 720, dpr: 1 },
			}),
		);
		client1.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.CUSTOM, {
				kind: 'REMOTE_NAVIGATE',
				tabId: 'tab-1',
				url: fixturePageUrl,
			}),
		);

		const mutFrame = await mutationsPromise;
		assert.equal(mutFrame.opcode, wire.WIRE_OP.MUTATIONS);

		// Wait briefly for inline script localStorage write to propagate to session store
		const deadline = Date.now() + 2000;
		while (Date.now() < deadline) {
			const s = store.getOrCreate(sessionId);
			if (
				s.getOriginStorage('local', fixtureOrigin).rw_key === 'persisted-value'
			) {
				break;
			}
			await new Promise((r) => setTimeout(r, 25));
		}

		const persisted = store.getOrCreate(sessionId);
		assert.match(
			persisted.getRequestCookies(fixturePageUrl),
			/\brw_sid=server-cookie-ok\b/,
		);
		assert.match(
			persisted.getDocumentCookies(fixturePageUrl),
			/\brw_pub=visible\b/,
		);
		assert.doesNotMatch(
			persisted.getDocumentCookies(fixturePageUrl),
			/\brw_sid=/,
		);
		assert.equal(
			persisted.getOriginStorage('local', fixtureOrigin).rw_key,
			'persisted-value',
		);

		client1.terminate();
		client1 = null;

		// Reconnect with same sessionId and verify cookies + localStorage persist
		client2 = new rwClient.RemoteWorkerClient(rwWsUrl, {
			sessionId,
			WebSocketImpl: WebSocket,
		});
		const secondMutations = waitForFrame(
			client2,
			(f) => f.opcode === wire.WIRE_OP.MUTATIONS,
			6000,
		);
		client2.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.INIT, {
				tabId: 'tab-2',
				url: 'about:blank',
				viewport: { width: 1280, height: 720, dpr: 1 },
			}),
		);
		client2.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.CUSTOM, {
				kind: 'REMOTE_NAVIGATE',
				tabId: 'tab-2',
				url: fixturePageUrl,
			}),
		);
		await secondMutations;

		assert.ok(seenCookies.length >= 2);
		assert.match(seenCookies[1].cookie, /\brw_sid=server-cookie-ok\b/);

		// Verify REMOTE_WORKER_SPAWN / REMOTE_WORKER_POST execute server-side
		const workerMsgPromise = waitForFrame(
			client2,
			(f) =>
				f.opcode === wire.WIRE_OP.CUSTOM &&
				f.payload &&
				(f.payload.kind === 'REMOTE_WORKER_MESSAGE' ||
					f.payload.type === 'REMOTE_WORKER_MESSAGE'),
			4000,
		);
		client2.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.CUSTOM, {
				kind: 'REMOTE_WORKER_SPAWN',
				tabId: 'tab-2',
				workerId: 'rw-worker-1',
				url: 'https://example.com/rw-worker-1.js',
				code: 'self.onmessage = (e) => self.postMessage({ pong: e.data.ping });',
			}),
		);
		client2.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.CUSTOM, {
				kind: 'REMOTE_WORKER_POST',
				tabId: 'tab-2',
				workerId: 'rw-worker-1',
				data: { ping: 'hello' },
			}),
		);
		const workerReply = await workerMsgPromise;
		assert.deepEqual(workerReply.payload.data, { pong: 'hello' });
	} finally {
		client1?.terminate();
		client2?.terminate();
		store.dispose();
		wss.close();
		await closeServer(rwHttpServer);
		await closeServer(fixtureServer);
	}
});

test('RemoteWorkerServer forwards desktop and mobile browser UA and headers', async () => {
	const seenHeaders = [];
	const fixtureServer = createServer((req, res) => {
		seenHeaders.push({ url: req.url, headers: req.headers });
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end('<!doctype html><html><body>ok</body></html>');
	});
	const rwHttpServer = createServer((req, res) => {
		res.writeHead(404);
		res.end('not found');
	});
	const wss = new WebSocketServer({ noServer: true });
	const store = rwServer.attachRemoteWorkerServer(wss, {
		rafLoopWindowMs: 250,
		rafLoopThreshold: 3,
		rafLoopMinDurationMs: 0,
	});
	rwHttpServer.on('upgrade', (req, socket, head) => {
		if ((req.url || '').startsWith('/_rw')) {
			wss.handleUpgrade(req, socket, head, (ws) => {
				wss.emit('connection', ws, req);
			});
		} else {
			socket.destroy();
		}
	});
	const fixtureBase = await listenServer(fixtureServer);
	const rwBase = await listenServer(rwHttpServer);
	const rwWsUrl = rwBase.replace(/^http:/, 'ws:') + '/_rw';
	const mobileUa =
		'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36';
	const desktopUa =
		'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

	let desktopClient;
	let mobileClient;
	try {
		desktopClient = new rwClient.RemoteWorkerClient(rwWsUrl, {
			sessionId: 'ua-desktop-test-1',
			WebSocketImpl: WebSocket,
		});
		const desktopMut = waitForFrame(
			desktopClient,
			(f) => f.opcode === wire.WIRE_OP.MUTATIONS,
			6000,
		);
		desktopClient.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.INIT, {
				tabId: 'ua-d',
				url: 'about:blank',
				hostEnv: {
					userAgent: desktopUa,
					language: 'en-US',
					languages: ['en-US', 'en'],
					userAgentData: {
						brands: [
							{ brand: 'Not/A)Brand', version: '8' },
							{ brand: 'Chromium', version: '158' },
							{ brand: 'Google Chrome', version: '158' },
						],
						mobile: false,
						platform: 'Linux',
					},
				},
			}),
		);
		desktopClient.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.CUSTOM, {
				kind: 'REMOTE_NAVIGATE',
				tabId: 'ua-d',
				url: `${fixtureBase}/desktop`,
			}),
		);
		await desktopMut;

		mobileClient = new rwClient.RemoteWorkerClient(rwWsUrl, {
			sessionId: 'ua-mobile-test-1',
			WebSocketImpl: WebSocket,
		});
		const mobileMut = waitForFrame(
			mobileClient,
			(f) => f.opcode === wire.WIRE_OP.MUTATIONS,
			6000,
		);
		mobileClient.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.INIT, {
				tabId: 'ua-m',
				url: 'about:blank',
				hostEnv: {
					userAgent: mobileUa,
					language: 'en-GB',
					languages: ['en-GB', 'en'],
					userAgentData: {
						brands: [
							{ brand: 'Not/A)Brand', version: '8' },
							{ brand: 'Chromium', version: '158' },
							{ brand: 'Google Chrome', version: '158' },
						],
						mobile: true,
						platform: 'Android',
					},
				},
			}),
		);
		mobileClient.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.CUSTOM, {
				kind: 'REMOTE_NAVIGATE',
				tabId: 'ua-m',
				url: `${fixtureBase}/mobile`,
			}),
		);
		await mobileMut;

		const d = seenHeaders.find((h) => h.url === '/desktop');
		const m = seenHeaders.find((h) => h.url === '/mobile');
		assert.ok(d && m, 'both desktop and mobile requests should arrive');
		assert.equal(d.headers['user-agent'], desktopUa);
		assert.doesNotMatch(String(d.headers['user-agent']), /node/i);
		assert.equal(d.headers['sec-ch-ua-mobile'], '?0');
		assert.equal(d.headers['sec-ch-ua-platform'], '"Linux"');
		assert.equal(d.headers['sec-fetch-dest'], 'document');
		assert.match(String(d.headers['sec-fetch-mode']), /^(?:navigate|cors)$/);
		assert.match(String(d.headers['sec-ch-ua']), /Google Chrome";v="158"/);
		assert.match(String(d.headers['accept']), /text\/html/);
		assert.match(String(d.headers['accept-language']), /en-US/);

		assert.equal(m.headers['user-agent'], mobileUa);
		assert.equal(m.headers['sec-ch-ua-mobile'], '?1');
		assert.equal(m.headers['sec-ch-ua-platform'], '"Android"');
		assert.match(String(m.headers['accept-language']), /en-GB/);
	} finally {
		desktopClient?.terminate();
		mobileClient?.terminate();
		store.dispose();
		wss.close();
		await closeServer(rwHttpServer);
		await closeServer(fixtureServer);
	}
});

test('RemoteWorkerServer emits js2wasm/HeapSuspend snapshot on MIGRATE_TO_BROWSER', async () => {
	const fixtureServer = createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(`<!doctype html>
<html>
<head><title>rAF Offload</title></head>
<body>
  <div id="c">0</div>
  <script>
    let n = 0;
    function step() {
      n++;
      window.__rafCount = n;
      const el = document.getElementById('c');
      if (el) el.textContent = String(n);
      if (n < 6) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  </script>
</body>
</html>`);
	});
	const rwHttpServer = createServer((req, res) => {
		res.writeHead(404);
		res.end('not found');
	});
	const wss = new WebSocketServer({ noServer: true });
	const store = rwServer.attachRemoteWorkerServer(wss, {
		rafLoopWindowMs: 250,
		rafLoopThreshold: 3,
		rafLoopMinDurationMs: 0,
	});
	rwHttpServer.on('upgrade', (req, socket, head) => {
		if ((req.url || '').startsWith('/_rw')) {
			wss.handleUpgrade(req, socket, head, (ws) => {
				wss.emit('connection', ws, req);
			});
		} else {
			socket.destroy();
		}
	});
	const fixtureBase = await listenServer(fixtureServer);
	const rwBase = await listenServer(rwHttpServer);
	const rwWsUrl = rwBase.replace(/^http:/, 'ws:') + '/_rw';
	let client;
	try {
		client = new rwClient.RemoteWorkerClient(rwWsUrl, {
			sessionId: 'raf-heap-migrate-1',
			WebSocketImpl: WebSocket,
		});
		const migratePromise = waitForFrame(
			client,
			(f) =>
				f.opcode === wire.WIRE_OP.CUSTOM &&
				f.payload &&
				(f.payload.kind === 'MIGRATE_TO_BROWSER' ||
					f.payload.type === 'MIGRATE_TO_BROWSER'),
			6000,
		);
		client.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.INIT, {
				tabId: 'raf-tab-1',
				url: 'about:blank',
				viewport: { width: 1280, height: 720, dpr: 1 },
			}),
		);
		client.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.CUSTOM, {
				kind: 'REMOTE_NAVIGATE',
				tabId: 'raf-tab-1',
				url: `${fixtureBase}/raf`,
			}),
		);
		const frame = await migratePromise;
		assert.equal(frame.payload.reason, 'raf-loop');
		assert.ok(
			typeof frame.payload.snapshot?.html === 'string' &&
				frame.payload.snapshot.html.length > 0,
		);
		assert.ok(Array.isArray(frame.payload.snapshot?.state?.executedScripts));
		assert.ok(
			frame.payload.snapshot?.state?.heap &&
				typeof frame.payload.snapshot.state.heap === 'object',
			'expected non-null HeapSuspend snapshot on MIGRATE_TO_BROWSER',
		);
	} finally {
		client?.terminate();
		store.dispose();
		wss.close();
		await closeServer(rwHttpServer);
		await closeServer(fixtureServer);
	}
});

test('RemoteWorkerServer handles sequential navigation and 302 redirect to 429 cleanly', async () => {
	const fixtureServer = createServer((req, res) => {
		if (req.url === '/page-a') {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end('<!doctype html><html><body><p>Page A</p></body></html>');
			return;
		}
		if (req.url === '/search') {
			res.writeHead(302, { location: '/sorry' });
			res.end();
			return;
		}
		if (req.url === '/sorry') {
			res.writeHead(429, { 'content-type': 'text/html; charset=utf-8' });
			res.end(
				'<!doctype html><html><body><p>Verify you are human</p></body></html>',
			);
			return;
		}
		res.writeHead(404);
		res.end('not found');
	});
	const rwHttpServer = createServer((req, res) => {
		res.writeHead(404);
		res.end('not found');
	});
	const wss = new WebSocketServer({ noServer: true });
	const store = rwServer.attachRemoteWorkerServer(wss, {
		rafLoopWindowMs: 250,
		rafLoopThreshold: 3,
		rafLoopMinDurationMs: 0,
	});
	rwHttpServer.on('upgrade', (req, socket, head) => {
		if ((req.url || '').startsWith('/_rw')) {
			wss.handleUpgrade(req, socket, head, (ws) => {
				wss.emit('connection', ws, req);
			});
		} else {
			socket.destroy();
		}
	});
	const fixtureBase = await listenServer(fixtureServer);
	const rwBase = await listenServer(rwHttpServer);
	const rwWsUrl = rwBase.replace(/^http:/, 'ws:') + '/_rw';
	let client;
	try {
		client = new rwClient.RemoteWorkerClient(rwWsUrl, {
			sessionId: 'seq-nav-redirect-1',
			WebSocketImpl: WebSocket,
		});
		const firstMut = waitForFrame(
			client,
			(f) => f.opcode === wire.WIRE_OP.MUTATIONS,
			6000,
		);
		client.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.INIT, {
				tabId: 'nav-tab-1',
				url: 'about:blank',
				viewport: { width: 1280, height: 720, dpr: 1 },
			}),
		);
		client.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.CUSTOM, {
				kind: 'REMOTE_NAVIGATE',
				tabId: 'nav-tab-1',
				url: `${fixtureBase}/page-a`,
			}),
		);
		await firstMut;

		const sorryUrl = `${fixtureBase}/sorry`;
		const urlChangePromise = waitForFrame(
			client,
			(f) =>
				f.opcode === wire.WIRE_OP.CUSTOM &&
				f.payload?.kind === 'URL_CHANGE' &&
				f.payload?.url === sorryUrl,
			6000,
		);
		const secondMutPromise = waitForFrame(
			client,
			(f) => f.opcode === wire.WIRE_OP.MUTATIONS,
			6000,
		);
		const loadDonePromise = waitForFrame(
			client,
			(f) =>
				f.opcode === wire.WIRE_OP.CUSTOM &&
				f.payload?.kind === 'LOAD_STATE' &&
				f.payload?.loading === false,
			6000,
		);
		client.postMessage(
			wire.encodeWireFrame(wire.WIRE_OP.CUSTOM, {
				kind: 'REMOTE_NAVIGATE',
				tabId: 'nav-tab-1',
				url: `${fixtureBase}/search`,
			}),
		);
		const [urlFrame, , loadFrame] = await Promise.all([
			urlChangePromise,
			secondMutPromise,
			loadDonePromise,
		]);
		assert.equal(urlFrame.payload.url, sorryUrl);
		assert.equal(urlFrame.payload.replace, true);
		assert.equal(loadFrame.payload.loading, false);
	} finally {
		client?.terminate();
		store.dispose();
		wss.close();
		await closeServer(rwHttpServer);
		await closeServer(fixtureServer);
	}
});

test('createProxiedFetch routes HTTP requests through an upstream HTTP proxy', async () => {
	const rwServer = await import('../../dist/remote-worker-server.mjs');
	let seenRequestUrl = '';
	let seenHeader = '';
	const proxyServer = createServer((req, res) => {
		seenRequestUrl = req.url || '';
		seenHeader = String(req.headers['x-test-proxy'] || '');
		res.writeHead(200, {
			'content-type': 'text/plain; charset=utf-8',
			'x-proxied-by': 'mock-proxy',
		});
		res.end('proxied-ok');
	});
	const proxyBase = await listenServer(proxyServer);
	try {
		const proxiedFetch = rwServer.createProxiedFetch(proxyBase);
		const res = await proxiedFetch('http://example.invalid/hello?x=1', {
			headers: { 'x-test-proxy': 'yes' },
		});
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('x-proxied-by'), 'mock-proxy');
		assert.equal(await res.text(), 'proxied-ok');
		assert.equal(seenRequestUrl, 'http://example.invalid/hello?x=1');
		assert.equal(seenHeader, 'yes');
	} finally {
		await closeServer(proxyServer);
	}
});

test('RafLoopDetector requires sustained >1s rAF loop by default and rejects brief bursts or gaps', () => {
	const detector = new rwServer.RafLoopDetector();
	const tabId = 'tab-sustained-raf';
	const t0 = 1_000_000;

	// Brief burst (< 1s): 25 frames in 400ms must NOT trigger
	for (let i = 0; i < 25; i++) {
		assert.equal(detector.recordRaf(tabId, t0 + i * 16).triggered, false);
	}

	// Gap > maxGapMs (250ms) resets the streak
	assert.equal(detector.recordRaf(tabId, t0 + 1100).triggered, false);
	assert.equal(detector.recordRaf(tabId, t0 + 1100).durationMs, 0);

	// Sustained loop running every 50ms for >= 1000ms (21 frames = 1000ms) MUST trigger
	let triggered = false;
	for (let i = 1; i <= 21; i++) {
		const res = detector.recordRaf(tabId, t0 + 1100 + i * 50);
		if (res.triggered) {
			triggered = true;
			assert.ok(res.durationMs >= 1000);
		}
	}
	assert.equal(triggered, true);
});

test('VdomWorkerRuntime emits MIGRATE_TO_REMOTE when offloaded rAF loop goes idle', async () => {
	const vdom = await import('../../dist/vdom.mjs');
	const messages = [];
	const rt = new vdom.VdomWorkerRuntime((frame) => {
		if (frame && typeof frame === 'object' && frame.byteLength) {
			messages.push(wire.decodeWireFrame(frame));
		}
	});
	try {
		rt.handleMessage(
			wire.encodeWireFrame(wire.WIRE_OP.INIT, {
				tabId: 'return-tab-1',
				origin: 'https://example.test',
				viewport: { width: 1280, height: 720, dpr: 1 },
			}),
		);
		rt.handleMessage(
			wire.encodeWireFrame(wire.WIRE_OP.LOAD_HTML, {
				tabId: 'return-tab-1',
				url: 'https://example.test/game',
				html: '<!doctype html><html><body><p>Done</p></body></html>',
				initialCookies: 'sid=abc123',
				offloadedFromRemote: true,
				rafMinHoldMs: 100,
				rafIdleReturnMs: 150,
			}),
		);
		await new Promise((r) => setTimeout(r, 900));
		const ret = messages.find(
			(m) =>
				m.opcode === wire.WIRE_OP.CUSTOM &&
				m.payload?.kind === 'MIGRATE_TO_REMOTE',
		);
		assert.ok(ret, 'expected MIGRATE_TO_REMOTE after offloaded rAF idle');
		assert.equal(ret.payload.reason, 'raf-idle');
		assert.equal(ret.payload.snapshot?.url, 'https://example.test/game');
		assert.equal(ret.payload.snapshot?.cookies, 'sid=abc123');
	} finally {
		rt.dispose();
	}
});

test('WorkerPool.evictDeadSlot clears tab record so re-acquire succeeds', async () => {
	const vdom = await import('../../dist/vdom.mjs');
	const makeWorker = () => ({
		postMessage() {},
		addEventListener() {},
		removeEventListener() {},
		terminate() {},
	});
	const pool = new vdom.WorkerPool({ workerFactory: makeWorker });
	try {
		pool.acquire('tab-evict-1', 'https://discord.com', { dedicated: true });
		assert.equal(pool.evictDeadSlot('tab-evict-1', new Error('boom')), true);
		const reacquired = pool.acquire('tab-evict-1', 'https://google.com', {
			dedicated: true,
		});
		assert.ok(reacquired);
		assert.equal(reacquired.tabId, 'tab-evict-1');
	} finally {
		pool.dispose();
	}
});

test('RemoteWorkerClient preserves binary WS_EVENT and resource ArrayBuffer payloads over postMessage', async () => {
	const received = [];
	const rwHttpServer = createServer((_req, res) => {
		res.writeHead(404);
		res.end();
	});
	const wss = new WebSocketServer({ noServer: true });
	wss.on('connection', (ws) => {
		ws.on('message', (raw, isBinary) => {
			received.push({ raw, isBinary });
		});
	});
	rwHttpServer.on('upgrade', (req, socket, head) => {
		wss.handleUpgrade(req, socket, head, (ws) => {
			wss.emit('connection', ws, req);
		});
	});

	const rwBase = await listenServer(rwHttpServer);
	const rwWsUrl = rwBase.replace(/^http:/, 'ws:') + '/_rw';
	const expectedBytes = new Uint8Array([
		0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x42, 0x13,
	]);

	let client;
	try {
		client = new rwClient.RemoteWorkerClient(rwWsUrl, {
			sessionId: 'binary-ws-event-test',
			WebSocketImpl: WebSocket,
		});

		// 1. Pre-encoded WIRE_OP.WS_EVENT frame (ShadowFrame.sendWsEventToWorker path).
		const ab1 = expectedBytes.slice().buffer;
		const encodedFrame = wire.encodeWireFrame(wire.WIRE_OP.WS_EVENT, {
			type: 'message',
			wsId: 1,
			data: ab1,
		});
		client.postMessage(encodedFrame, [encodedFrame]);

		// 2. Plain object with ArrayBuffer (RemoteWorkerClient.postMessage fallback).
		const ab2 = expectedBytes.slice().buffer;
		client.postMessage(
			{
				opcode: wire.WIRE_OP.WS_EVENT,
				tabId: 'tab-ws-bin',
				type: 'message',
				wsId: 2,
				data: ab2,
			},
			[ab2],
		);

		// 3. Tab-wrapped plain object with ArrayBufferView (Uint8Array).
		const u8 = expectedBytes.slice();
		client.postMessage({
			__stompTabId: 'tab-ws-bin',
			data: {
				opcode: wire.WIRE_OP.WS_EVENT,
				tabId: 'tab-ws-bin',
				type: 'message',
				wsId: 3,
				data: u8,
			},
		});

		// 4. Plain object carrying binary bytes field (FETCH_RESOURCE_RESULT).
		const ab4 = expectedBytes.slice().buffer;
		client.postMessage(
			{
				type: 'FETCH_RESOURCE_RESULT',
				kind: 'FETCH_RESOURCE_RESULT',
				requestId: 99,
				ok: true,
				bytes: ab4,
			},
			[ab4],
		);

		const deadline = Date.now() + 3000;
		while (received.length < 4 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(received.length, 4, 'expected all 4 binary frames on server');

		for (let i = 0; i < 4; i++) {
			assert.equal(
				received[i].isBinary,
				true,
				`frame ${i} must arrive as binary, not JSON text`,
			);
			const buf = toArrayBuffer(received[i].raw);
			assert.ok(buf, `frame ${i} must convert to ArrayBuffer`);
			const decoded = wire.decodeWireFrame(buf);
			if (i < 3) {
				assert.equal(decoded.opcode, wire.WIRE_OP.WS_EVENT);
				assert.equal(decoded.payload.type, 'message');
				assert.equal(decoded.payload.wsId, i + 1);
				assert.ok(
					decoded.payload.data instanceof Uint8Array,
					`frame ${i} payload.data must be Uint8Array, not {}`,
				);
				assert.deepEqual(
					Array.from(decoded.payload.data),
					Array.from(expectedBytes),
				);
			} else {
				assert.equal(decoded.opcode, wire.WIRE_OP.CUSTOM);
				assert.equal(decoded.payload.type, 'FETCH_RESOURCE_RESULT');
				assert.equal(decoded.payload.requestId, 99);
				assert.ok(decoded.payload.bytes instanceof Uint8Array);
				assert.deepEqual(
					Array.from(decoded.payload.bytes),
					Array.from(expectedBytes),
				);
			}
		}
	} finally {
		client?.terminate();
		wss.close();
		await closeServer(rwHttpServer);
	}
});
