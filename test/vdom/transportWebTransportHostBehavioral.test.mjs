import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadWebTransportHost() {
	const outDir = join(
		tmpdir(),
		`stomp-wt-host-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'webTransportHost.mjs');
	await esbuild.build({
		entryPoints: ['src/transport/webTransportHost.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeSessionArgs(url, port) {
	return {
		url,
		origin: 'https://page.example',
		protocols: ['h3-test'],
		headers: [],
		hashes: [],
		port,
	};
}

test('transport webTransportHost: invalid URL, missing client, admit refusal, and successful handshake', async () => {
	const { mod, cleanup } = await loadWebTransportHost();
	try {
		// 1. Invalid URL fails fast and closes port
		const c1 = new MessageChannel();
		const [res1] = await mod.serveWebTransport(
			{},
			makeSessionArgs('not-a-valid-url', c1.port1),
		);
		assert.deepEqual(res1, { result: 'failure', error: 'invalid URL' });
		c1.port2.close();

		// 2. Transport without connect_udp fails before admit/open
		const c2 = new MessageChannel();
		const [res2] = await mod.serveWebTransport(
			{},
			makeSessionArgs('https://wt.example/path', c2.port1),
		);
		assert.deepEqual(res2, {
			result: 'failure',
			error: 'no WebTransport on this transport',
		});
		c2.port2.close();

		// Fake stomp-h3 module loaded via data: URL
		const fakeModuleSource = `
			export default async function init() {}
			export async function connect_webtransport(_url, _r, _w, _opts) {
				let resolveClosed;
				const closedPromise = new Promise((r) => { resolveClosed = r; });
				let dgramSent = 0;
				return {
					protocol: 'h3-test',
					max_datagram_size: 1200,
					async open_bi() { return 1; },
					async open_uni() { return 2; },
					async accept_bi() { return undefined; },
					async accept_uni() { return undefined; },
					async read() { return undefined; },
					async write() {},
					async finish() {},
					reset() {},
					stop() {},
					release() {},
					send_datagram() { dgramSent++; return true; },
					async read_datagram() {
						await closedPromise;
						return undefined;
					},
					close(code, reason) { resolveClosed({ closeCode: code, reason }); },
					closed() { return closedPromise; },
					stats() { return { handshakeMs: 5, rttMs: 2 }; },
				};
			}
		`;
		const fakeModuleUrl = `data:text/javascript;base64,${Buffer.from(fakeModuleSource).toString('base64')}`;

		const transport = {
			client: {
				async connect_udp() {
					return {
						read: new ReadableStream({
							start(c) {
								c.close();
							},
						}),
						write: new WritableStream(),
					};
				},
			},
		};
		mod.useWebTransportModule(transport, fakeModuleUrl);

		// 3. admit() returns false -> refused
		const c3 = new MessageChannel();
		const [res3] = await mod.serveWebTransport(
			transport,
			makeSessionArgs('https://wt.example/path', c3.port1),
			async () => false,
		);
		assert.deepEqual(res3, { result: 'failure', error: 'refused' });
		c3.port2.close();

		// 4. Successful handshake and clean close message
		const c4 = new MessageChannel();
		const [res4] = await mod.serveWebTransport(
			transport,
			makeSessionArgs('https://wt.example/path', c4.port1),
			async () => true,
		);
		assert.deepEqual(res4, {
			result: 'success',
			protocol: 'h3-test',
			maxDatagramSize: 1200,
		});
		const closedInfo = await new Promise((resolve) => {
			c4.port2.addEventListener('message', (ev) => {
				if (ev.data?.t === 'Z') resolve(ev.data);
			});
			c4.port2.start();
			c4.port2.postMessage({ t: 'c', code: 0, reason: 'done' });
		});
		assert.equal(closedInfo.code, 0);
		assert.equal(closedInfo.reason, 'done');
		c4.port2.close();
	} finally {
		cleanup();
	}
});
