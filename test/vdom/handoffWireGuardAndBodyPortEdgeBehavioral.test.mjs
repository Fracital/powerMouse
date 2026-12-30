import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('HandoffTransport replays safe bodyless requests on CONTROLLER_REPLACED/RETIRED, tracks settled(), and forwards requeue', async () => {
	const {
		default: HandoffTransport,
		CONTROLLER_REPLACED,
		CONTROLLER_RETIRED,
	} = await loadModule('src/transport/HandoffTransport.ts');

	const requeues = [];
	const okRes = { status: 200, statusText: 'OK', headers: [], body: null };
	let successorInited = false;
	const successor = {
		ready: false,
		async init() {
			successorInited = true;
			this.ready = true;
		},
		requeue: (id, op) => requeues.push(['next', id, op]),
		request: async () => okRes,
		connect() {
			throw new Error('unused');
		},
	};

	const makeRemote = (failMsg) => ({
		ready: true,
		async init() {},
		close() {},
		requeue: (id, op) => requeues.push(['old', id, op]),
		async request() {
			throw new Error(failMsg);
		},
		connect(_u, _p, _h, onopen) {
			queueMicrotask(() => onopen('', ''));
			return [() => {}, () => {}];
		},
	});

	// Replayable GET on CONTROLLER_REPLACED succeeds via successor
	const ht = new HandoffTransport(
		makeRemote(CONTROLLER_REPLACED),
		async () => successor,
	);
	assert.equal(
		await ht.request(
			new URL('https://example.com/'),
			'get',
			null,
			[],
			undefined,
		),
		okRes,
	);
	assert.equal(successorInited, true);
	ht.requeue('r1', 'raise');
	assert.deepEqual(requeues, [
		['old', 'r1', 'raise'],
		['next', 'r1', 'raise'],
	]);

	// Replayable HEAD on CONTROLLER_RETIRED succeeds via successor
	const ht2 = new HandoffTransport(
		makeRemote(CONTROLLER_RETIRED),
		async () => successor,
	);
	assert.equal(
		await ht2.request(
			new URL('https://example.com/'),
			'HEAD',
			null,
			[],
			undefined,
		),
		okRes,
	);

	// POST or body present does not replay
	await assert.rejects(
		() =>
			ht.request(new URL('https://example.com/'), 'POST', null, [], undefined),
		/Controller replaced/,
	);
	await assert.rejects(
		() =>
			ht.request(new URL('https://example.com/'), 'GET', 'body', [], undefined),
		/Controller replaced/,
	);

	// connect() holds settled() until onopen fires
	let settledDone = false;
	ht.connect(
		new URL('wss://example.com/ws'),
		[],
		[],
		() => {},
		() => {},
		() => {},
		() => {},
	);
	const settledP = ht.settled().then(() => {
		settledDone = true;
	});
	assert.equal(settledDone, false);
	await settledP;
	assert.equal(settledDone, true);
});

test('proxyTunnel parseWireGuardConfig strips comments, parses valid keys/MTU/keepalive, and ignores __proto__', async () => {
	const { parseWireGuardConfig } = await loadModule(
		'src/transport/proxyTunnel.ts',
	);

	const priv = 'A'.repeat(43) + '=';
	const pub = 'B'.repeat(43) + '=';
	const ini = [
		'# leading comment',
		'[Interface]',
		`PrivateKey = ${priv} ; inline`,
		'Address = 10.0.0.2/32, fd00::2/128',
		'DNS = 1.1.1.1, 8.8.8.8',
		'MTU = 1420',
		'__proto__ = polluted',
		'',
		'[Peer]',
		`PublicKey = ${pub}`,
		'Endpoint = wg.example.com:51820',
		'PersistentKeepalive = 25',
	].join('\n');

	const cfg = parseWireGuardConfig(ini);
	assert.equal(cfg.type, 'wireguard');
	assert.equal(cfg.privateKey, priv);
	assert.equal(cfg.peerPublicKey, pub);
	assert.equal(cfg.endpoint, 'wg.example.com:51820');
	assert.equal(cfg.address, '10.0.0.2/32');
	assert.equal(cfg.dns, '1.1.1.1');
	assert.equal(cfg.mtu, 1420);
	assert.equal(cfg.keepalive, 25);
	assert.equal({}.polluted, undefined);

	assert.throws(
		() => parseWireGuardConfig('[Interface]\n'),
		/key|endpoint|address/i,
	);
});

test('bodyPort sendBody with owned=false copies without detaching caller buffers', async () => {
	const { sendBody, receiveBody } = await loadModule(
		'src/transport/bodyPort.ts',
	);

	const caller = new Uint8Array([5, 6, 7, 8]);
	const src = new ReadableStream({
		start(c) {
			c.enqueue(caller);
			c.close();
		},
	});
	const body = receiveBody(sendBody(src, false));
	const r = body.getReader();
	const got = [];
	for (;;) {
		const { done, value } = await r.read();
		if (done) break;
		got.push(...value);
	}
	assert.deepEqual(got, [5, 6, 7, 8]);
	// Caller's buffer must remain intact (not detached) when owned=false
	assert.equal(caller.byteLength, 4);
	assert.deepEqual(Array.from(caller), [5, 6, 7, 8]);
});
