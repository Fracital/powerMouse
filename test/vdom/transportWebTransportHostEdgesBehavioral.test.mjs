import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadWebTransportHost() {
	const outDir = join(
		tmpdir(),
		`stomp-wt-host-edges-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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
		outDir,
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeArgs(url, port) {
	return {
		url,
		origin: 'https://page.example',
		protocols: ['h3'],
		headers: [['x-test', '1']],
		hashes: [],
		port,
	};
}

test('webTransportHost: module without connect_webtransport fails before admit or UDP', async () => {
	const { outDir, mod, cleanup } = await loadWebTransportHost();
	const modPath = join(outDir, 'no-wt-client.mjs');
	writeFileSync(modPath, 'export default async () => {};\n', 'utf8');
	const ch = new MessageChannel();
	try {
		const base = {
			client: {
				connect_udp: async () => {
					throw new Error('should not call connect_udp');
				},
			},
		};
		mod.useWebTransportModule(base, pathToFileURL(modPath).href);
		let admitCalled = false;
		const [res] = await mod.serveWebTransport(
			base,
			makeArgs('https://wt.example/s', ch.port1),
			async () => {
				admitCalled = true;
				return true;
			},
		);
		assert.deepEqual(res, {
			result: 'failure',
			error: 'no WebTransport on this transport',
		});
		assert.equal(admitCalled, false);
	} finally {
		ch.port2.close();
		cleanup();
	}
});

test('webTransportHost: wrapped transport layers resolve module, client, pem, and allow when admit throws', async () => {
	const { outDir, mod, cleanup } = await loadWebTransportHost();
	const modPath = join(outDir, 'mock-wt.mjs');
	writeFileSync(
		modPath,
		`
export const seen = [];
export default async () => {};
export async function connect_webtransport(url, _r, _w, opts) {
	seen.push({ url, opts });
	return {
		protocol: 'h3',
		max_datagram_size: 1200,
		open_bi: async () => 1,
		open_uni: async () => 2,
		accept_bi: async () => undefined,
		accept_uni: async () => undefined,
		read: async () => undefined,
		write: async () => {},
		finish: async () => {},
		reset: () => {},
		stop: () => {},
		release: () => {},
		send_datagram: () => true,
		read_datagram: async () => undefined,
		close: () => {},
		closed: () => new Promise(() => {}),
	};
}
`,
		'utf8',
	);
	const ch = new MessageChannel();
	try {
		const inner = {
			client: {
				connect_udp: async () => ({
					read: new ReadableStream({ start() {} }),
					write: new WritableStream({}),
				}),
			},
		};
		const outer = { base: inner };
		mod.useWebTransportModule(
			inner,
			pathToFileURL(modPath).href,
			'-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
		);

		const [res] = await mod.serveWebTransport(
			outer,
			makeArgs('https://wt.example:8443/chat', ch.port1),
			async () => {
				throw new Error('blocker failed');
			},
		);
		assert.equal(res.result, 'success');
		assert.equal(res.protocol, 'h3');
		assert.equal(res.maxDatagramSize, 1200);

		const mock = await import(pathToFileURL(modPath).href);
		assert.equal(mock.seen.length, 1);
		assert.equal(mock.seen[0].url, 'https://wt.example:8443/chat');
		assert.match(mock.seen[0].opts.pem, /BEGIN CERTIFICATE/);
		assert.deepEqual(mock.seen[0].opts.headers, [['x-test', '1']]);
	} finally {
		ch.port1.close();
		ch.port2.close();
		cleanup();
	}
});

test('webTransportHost: connect_udp throw and handshake rejection abort UDP write stream', async () => {
	const { outDir, mod, cleanup } = await loadWebTransportHost();
	const modPath = join(outDir, 'reject-wt.mjs');
	writeFileSync(
		modPath,
		`
export default async () => {};
export async function connect_webtransport() {
	throw new Error('handshake boom');
}
`,
		'utf8',
	);
	const ch1 = new MessageChannel();
	const ch2 = new MessageChannel();
	try {
		const t1 = {
			client: {
				connect_udp: async () => {
					throw new Error('udp boom');
				},
			},
		};
		mod.useWebTransportModule(t1, pathToFileURL(modPath).href);
		const [r1] = await mod.serveWebTransport(
			t1,
			makeArgs('https://wt.example/a', ch1.port1),
		);
		assert.deepEqual(r1, { result: 'failure', error: 'udp boom' });

		let aborted = false;
		const t2 = {
			client: {
				connect_udp: async () => ({
					read: new ReadableStream({ start() {} }),
					write: new WritableStream({
						abort() {
							aborted = true;
						},
					}),
				}),
			},
		};
		mod.useWebTransportModule(t2, pathToFileURL(modPath).href);
		const [r2] = await mod.serveWebTransport(
			t2,
			makeArgs('https://wt.example/b', ch2.port1),
		);
		assert.deepEqual(r2, { result: 'failure', error: 'handshake boom' });
		await Promise.resolve();
		assert.equal(aborted, true);
	} finally {
		ch1.port2.close();
		ch2.port2.close();
		cleanup();
	}
});
