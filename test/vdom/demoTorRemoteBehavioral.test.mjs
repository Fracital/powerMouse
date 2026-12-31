import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRemoteService() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('demo/public/tor-client/remote.mjs')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-tor-service',
				setup(build) {
					build.onResolve({ filter: /^\.\/service\.mjs$/ }, () => ({
						path: 'stub:tor-service',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export class TorService {
								constructor() {}
								onStatus() { return () => {}; }
								async init() { return false; }
								async admit() { return false; }
								newIdentity() {}
								newCircuitFor() {}
								async circuitFor() { return null; }
								async forgetState() { return null; }
								async connect() { throw new Error('unused'); }
							}
						`,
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

test('RemoteService.for caches per port, sends hello metadata, and tracks status', async (t) => {
	const { RemoteService } = await loadRemoteService();
	const { port1, port2 } = new MessageChannel();
	t.after(() => {
		port1.close();
		port2.close();
	});
	const received = [];

	port2.onmessage = ({ data }) => {
		received.push(data);
		if (data?.type === 'hello') {
			port2.postMessage({
				type: 'status',
				status: { state: 'ready', progress: 100, summary: 'Ready' },
			});
		} else if (data?.type === 'init') {
			port2.postMessage({ type: 'done', id: data.id, value: true });
		} else if (data?.type === 'admit') {
			port2.postMessage({
				type: 'done',
				id: data.id,
				value: data.target === 'relay:9001',
			});
		} else if (data?.type === 'circuit') {
			port2.postMessage({
				type: 'done',
				id: data.id,
				error: 'no circuit yet',
			});
		} else if (data?.type === 'forgetState') {
			port2.postMessage({
				type: 'done',
				id: data.id,
				value: { token: data.token },
			});
		}
	};

	const r1 = RemoteService.for(port1, {
		wisp: 'wss://wisp.example/',
		storageName: 'tor-test',
		wasm: 123,
		session: 'sess-1',
		bootstrap: 'boot-data',
	});
	const r2 = RemoteService.for(port1, { wisp: 'wss://other.example/' });
	assert.equal(r1, r2);

	const statuses = [];
	const unsub = r1.onStatus((s) => statuses.push(s));

	assert.equal(await r1.init(), true);
	assert.equal(r1.status.state, 'ready');
	assert.equal(statuses.length, 1);

	unsub();
	port2.postMessage({
		type: 'status',
		status: { state: 'bootstrapping', progress: 50, summary: 'Halfway' },
	});

	assert.equal(await r1.admit('relay:9001'), true);
	assert.equal(await r1.admit('blocked:80'), false);
	await assert.rejects(
		() => r1.circuitFor('https://example.com/'),
		/no circuit yet/,
	);
	assert.deepEqual(await r1.forgetState('tok-7'), { token: 'tok-7' });

	await r1.newIdentity();
	await r1.newCircuitFor('https://example.com/');
	await new Promise((resolve) => setTimeout(resolve, 10));

	// Unsubscribed listener does not receive the second status update.
	assert.equal(statuses.length, 1);
	assert.equal(r1.status.state, 'bootstrapping');

	// Verify hello stripped non-string wasm and included string session/bootstrap.
	const hello = received[0];
	assert.deepEqual(hello, {
		type: 'hello',
		wisp: 'wss://wisp.example/',
		storageName: 'tor-test',
		session: 'sess-1',
		bootstrap: 'boot-data',
	});
	assert.ok(received.some((m) => m.type === 'newIdentity'));
	assert.ok(
		received.some(
			(m) => m.type === 'newCircuit' && m.url === 'https://example.com/',
		),
	);

	port1.close();
	port2.close();
});

test('RemoteService.connect opens streamOverPort on open and rejects on error', async (t) => {
	const { RemoteService } = await loadRemoteService();
	const { port1, port2 } = new MessageChannel();
	t.after(() => {
		port1.close();
		port2.close();
	});

	port2.onmessage = ({ data }) => {
		if (data?.type === 'hello') {
			port2.postMessage({
				type: 'status',
				status: { state: 'ready', progress: 100, summary: 'Ready' },
			});
		} else if (data?.type === 'connect') {
			if (data.host === 'ok.example') {
				data.stream.postMessage({ type: 'open' });
				data.stream.postMessage({
					type: 'data',
					chunk: new Uint8Array([4, 5, 6]),
				});
				data.stream.postMessage({ type: 'end' });
				data.stream.close();
			} else {
				data.stream.postMessage({ type: 'error', message: 'refused' });
				data.stream.close();
			}
		}
	};

	const remote = RemoteService.for(port1, {
		wisp: 'wss://wisp.example/',
		storageName: 'tor-connect',
	});

	const stream = await remote.connect('ok.example', 443, 'https://ok.example');
	const reader = stream.readable.getReader();
	const first = await reader.read();
	assert.deepEqual(Array.from(first.value), [4, 5, 6]);
	const second = await reader.read();
	assert.equal(second.done, true);

	await assert.rejects(
		() => remote.connect('bad.example', 443, 'https://bad.example'),
		/refused/,
	);

	port1.close();
	port2.close();
});
