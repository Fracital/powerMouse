import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSharedWorker() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('demo/public/tor-client/shared.mjs')],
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
							export const created = [];
							export class TorService {
								status = { state: 'starting', progress: 0, summary: 'Starting' };
								#listeners = new Set();
								constructor(opts) {
									this.opts = opts;
									this.sessions = [];
									this.identities = 0;
									this.circuits = [];
									created.push(this);
								}
								onStatus(fn) {
									this.#listeners.add(fn);
									return () => this.#listeners.delete(fn);
								}
								emitStatus(status) {
									this.status = status;
									for (const fn of this.#listeners) fn(status);
								}
								newSession(session) {
									this.sessions.push(session);
								}
								async init() {
									this.emitStatus({ state: 'ready', progress: 100, summary: 'Ready' });
									return true;
								}
								async admit(target) {
									return target === 'relay:9001';
								}
								newIdentity() {
									this.identities++;
								}
								newCircuitFor(url) {
									this.circuits.push(url);
								}
								async circuitFor(url) {
									return 'circ:' + url;
								}
								async forgetState(token) {
									return { token };
								}
								async connect(host) {
									if (host === 'bad.example') throw new Error('denied');
									return {
										readable: new ReadableStream({
											start(c) {
												c.enqueue(new Uint8Array([1, 2, 3]));
												c.close();
											},
										}),
										writable: new WritableStream(),
									};
								}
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

test('shared.mjs deduplicates TorService per wisp+storageName, routes RPCs, broadcasts status, and streams connect', async (t) => {
	const connectHandlers = [];
	const prevSelf = globalThis.self;
	globalThis.self = {
		addEventListener(type, fn) {
			if (type === 'connect') connectHandlers.push(fn);
		},
	};
	t.after(() => {
		if (prevSelf === undefined) delete globalThis.self;
		else globalThis.self = prevSelf;
	});

	await loadSharedWorker();
	assert.equal(connectHandlers.length, 1);

	const tabA = new MessageChannel();
	const tabB = new MessageChannel();
	t.after(() => {
		tabA.port1.close();
		tabA.port2.close();
		tabB.port1.close();
		tabB.port2.close();
	});

	const msgsA = [];
	const msgsB = [];
	tabA.port1.onmessage = ({ data }) => msgsA.push(data);
	tabB.port1.onmessage = ({ data }) => msgsB.push(data);

	connectHandlers[0]({ ports: [tabA.port2] });
	connectHandlers[0]({ ports: [tabB.port2] });

	// Messages before hello are ignored.
	tabA.port1.postMessage({ type: 'init', id: 0 });
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(msgsA.length, 0);

	// Both tabs share the same wisp + storageName key.
	tabA.port1.postMessage({
		type: 'hello',
		wisp: 'wss://wisp.example/',
		storageName: 'shared-1',
		session: 's1',
	});
	tabB.port1.postMessage({
		type: 'hello',
		wisp: 'wss://wisp.example/',
		storageName: 'shared-1',
		session: 's2',
	});

	tabA.port1.postMessage({ type: 'init', id: 1 });
	tabA.port1.postMessage({ type: 'admit', id: 2, target: 'relay:9001' });
	tabA.port1.postMessage({
		type: 'circuit',
		id: 3,
		url: 'https://example.com/',
	});
	tabA.port1.postMessage({ type: 'forgetState', id: 4, token: 'tok-9' });
	tabA.port1.postMessage({ type: 'newIdentity' });
	tabA.port1.postMessage({
		type: 'newCircuit',
		url: 'https://example.com/',
	});

	await new Promise((resolve) => setTimeout(resolve, 25));

	assert.ok(
		msgsA.some((m) => m.type === 'done' && m.id === 1 && m.value === true),
	);
	assert.ok(
		msgsA.some((m) => m.type === 'done' && m.id === 2 && m.value === true),
	);
	assert.ok(
		msgsA.some(
			(m) =>
				m.type === 'done' &&
				m.id === 3 &&
				m.value === 'circ:https://example.com/',
		),
	);
	assert.ok(
		msgsA.some(
			(m) => m.type === 'done' && m.id === 4 && m.value?.token === 'tok-9',
		),
	);
	// Status broadcast reached tab B as well.
	assert.ok(
		msgsB.some((m) => m.type === 'status' && m.status?.state === 'ready'),
	);

	// Connect success streams data over transferred port.
	const okStream = new MessageChannel();
	t.after(() => okStream.port1.close());
	const okEvents = [];
	const okDone = new Promise((resolve) => {
		okStream.port1.onmessage = ({ data }) => {
			okEvents.push(data);
			if (data?.type === 'end') resolve();
		};
	});
	tabA.port1.postMessage(
		{
			type: 'connect',
			host: 'ok.example',
			port: 443,
			site: 'https://ok.example',
			stream: okStream.port2,
		},
		[okStream.port2],
	);
	await okDone;
	assert.equal(okEvents[0].type, 'open');
	assert.equal(okEvents[1].type, 'data');
	assert.deepEqual(Array.from(okEvents[1].chunk), [1, 2, 3]);
	assert.equal(okEvents[2].type, 'end');

	// Connect failure posts error and closes stream port.
	const badStream = new MessageChannel();
	t.after(() => badStream.port1.close());
	const badEvent = await new Promise((resolve) => {
		badStream.port1.onmessage = ({ data }) => resolve(data);
		tabA.port1.postMessage(
			{
				type: 'connect',
				host: 'bad.example',
				port: 443,
				site: 'https://bad.example',
				stream: badStream.port2,
			},
			[badStream.port2],
		);
	});
	assert.deepEqual(badEvent, { type: 'error', message: 'denied' });

	// bye detaches tab B cleanly.
	tabB.port1.postMessage({ type: 'bye' });
	await new Promise((resolve) => setTimeout(resolve, 10));
});
