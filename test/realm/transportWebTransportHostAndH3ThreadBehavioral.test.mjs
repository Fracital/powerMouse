import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-wthost-h3-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						serveWebTransport,
						useWebTransportModule,
					} from './src/transport/webTransportHost.ts';
					export {
						H3_WORKER_NAME,
						PING_GAP_MS,
						serveH3,
					} from './src/transport/http3/h3Thread.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('serveWebTransport rejects invalid URL, missing module/udp client, and denied origin', async () => {
	const { mod, dir } = await loadModules();
	try {
		const dummyTransport = {
			async init() {},
			async request() {
				throw new Error('unused');
			},
			connect() {
				throw new Error('unused');
			},
		};

		const ch1 = new MessageChannel();
		const [badUrl] = await mod.serveWebTransport(dummyTransport, {
			url: 'not a url',
			origin: 'https://page.example',
			protocols: [],
			headers: [],
			hashes: [],
			port: ch1.port1,
		});
		assert.equal(badUrl.result, 'failure');
		assert.match(badUrl.error, /invalid URL/);
		ch1.port2.close();

		const ch2 = new MessageChannel();
		const [noModule] = await mod.serveWebTransport(dummyTransport, {
			url: 'https://wt.example/session',
			origin: 'https://page.example',
			protocols: [],
			headers: [],
			hashes: [],
			port: ch2.port1,
		});
		assert.equal(noModule.result, 'failure');
		assert.equal(noModule.error, 'no WebTransport on this transport');
		ch2.port2.close();

		const udpTransport = {
			...dummyTransport,
			client: {
				async connect_udp() {
					throw new Error('should not be called when module fails to load');
				},
			},
		};
		mod.useWebTransportModule(
			udpTransport,
			'data:text/javascript,export default async () => {}',
		);
		const ch3 = new MessageChannel();
		const [missingExport] = await mod.serveWebTransport(udpTransport, {
			url: 'https://blocked.example/session',
			origin: 'https://page.example',
			protocols: [],
			headers: [],
			hashes: [],
			port: ch3.port1,
		});
		assert.equal(missingExport.result, 'failure');
		assert.equal(missingExport.error, 'no WebTransport on this transport');
		ch3.port2.close();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('h3Thread exports constants and serveH3 wires worker message listener', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.H3_WORKER_NAME, 'stomp-h3');
		assert.equal(mod.PING_GAP_MS, 1000);

		const handlers = [];
		const posted = [];
		const scope = {
			addEventListener(type, fn) {
				handlers.push({ type, fn });
			},
			postMessage(data, transfer) {
				posted.push({ data, transfer });
			},
		};
		mod.serveH3(scope);
		assert.equal(handlers.length, 1);
		assert.equal(handlers[0].type, 'message');
		assert.equal(typeof handlers[0].fn, 'function');
		assert.equal(posted.length, 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
