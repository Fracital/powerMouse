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

test('HandoffTransport replays safe bodyless requests on replacement and tracks settled()', async () => {
	const {
		default: HandoffTransport,
		CONTROLLER_REPLACED,
		CONTROLLER_RETIRED,
	} = await loadModule('src/transport/HandoffTransport.ts');

	const okRes = {
		status: 200,
		statusText: 'OK',
		headers: [],
		body: new Uint8Array([1, 2, 3]),
	};
	let successorCalls = 0;
	let successorInit = 0;
	const successor = {
		ready: false,
		async init() {
			successorInit++;
			this.ready = true;
		},
		async request() {
			successorCalls++;
			return okRes;
		},
	};

	const replacedRemote = {
		ready: true,
		init: async () => {},
		close: () => {},
		requeue: () => {},
		async request() {
			throw new Error(CONTROLLER_REPLACED);
		},
		connect() {
			throw new Error('unused');
		},
	};

	const t1 = new HandoffTransport(replacedRemote, async () => successor);
	const r1 = await t1.request(
		new URL('https://example.com/'),
		'get',
		null,
		[],
		undefined,
	);
	assert.equal(r1, okRes);
	assert.equal(successorInit, 1);
	assert.equal(successorCalls, 1);

	// Non-replayable POST must NOT replay
	await assert.rejects(
		() =>
			t1.request(new URL('https://example.com/'), 'POST', null, [], undefined),
		new RegExp(CONTROLLER_REPLACED),
	);
	assert.equal(successorCalls, 1);

	// Body present must NOT replay even on GET
	await assert.rejects(
		() =>
			t1.request(new URL('https://example.com/'), 'GET', 'abc', [], undefined),
		new RegExp(CONTROLLER_REPLACED),
	);
	assert.equal(successorCalls, 1);

	// Retired channel with aborted signal must NOT replay
	const retiredRemote = {
		...replacedRemote,
		async request() {
			throw new Error(CONTROLLER_RETIRED);
		},
	};
	const ac = new AbortController();
	ac.abort(new Error('aborted'));
	const t2 = new HandoffTransport(retiredRemote, async () => successor);
	await assert.rejects(
		() =>
			t2.request(new URL('https://example.com/'), 'HEAD', null, [], ac.signal),
		new RegExp(CONTROLLER_RETIRED),
	);
	assert.equal(successorCalls, 1);

	// connect() decrements #inFlight once even if both onopen and onclose fire
	let fireOpen;
	let fireClose;
	const wsRemote = {
		...replacedRemote,
		connect(_url, _protos, _hdrs, onopen, _onmsg, onclose) {
			fireOpen = () => onopen('', '');
			fireClose = () => onclose(1000, 'bye');
			return [() => {}, () => {}];
		},
	};
	const t3 = new HandoffTransport(wsRemote, async () => undefined);
	t3.connect(
		new URL('wss://example.com/'),
		[],
		[],
		() => {},
		() => {},
		() => {},
		() => {},
	);
	let settled = false;
	const wait = t3.settled().then(() => {
		settled = true;
	});
	await Promise.resolve();
	assert.equal(settled, false);
	fireOpen();
	fireClose();
	await wait;
	assert.equal(settled, true);
});

test('proxyTunnel parseProxyConfig defaults and buildHttpConnectRequest formatting', async () => {
	const { parseProxyConfig, buildHttpConnectRequest } = await loadModule(
		'src/transport/proxyTunnel.ts',
	);

	assert.equal(parseProxyConfig('socks5://proxy.example').port, 1080);
	assert.equal(parseProxyConfig('socks4://proxy.example').port, 1080);
	assert.equal(parseProxyConfig('http://proxy.example').port, 8080);
	assert.equal(parseProxyConfig('https://proxy.example').port, 443);

	const req = new TextDecoder().decode(
		buildHttpConnectRequest(
			{
				type: 'http',
				host: 'proxy.example',
				port: 8080,
				username: 'alice',
				password: 'secret',
			},
			'::1',
			443,
		),
	);
	assert.match(req, /^CONNECT \[::1\]:443 HTTP\/1\.1\r\n/);
	assert.match(req, /Host: \[::1\]:443\r\n/);
	assert.match(req, /Proxy-Authorization: Basic /);
	assert.ok(req.endsWith('\r\n\r\n'));
});

test('wispWebTransport relayPlan, discoveryURL, and firstStartMs edge cases', async () => {
	const { relayPlan, discoveryURL, firstStartMs } = await loadModule(
		'src/transport/wispWebTransport.ts',
	);

	assert.ok(firstStartMs(0) >= 0);
	assert.ok(Number.isFinite(firstStartMs(10_000)));
	assert.ok(firstStartMs(10_000) <= 10_000);

	const plan = relayPlan('wss://relay.example/wisp/', {});
	assert.ok(plan && typeof plan.key === 'string' && plan.key.length > 0);
	assert.equal(plan.discovery, 'https://relay.example/webtransport.json');

	const custom = discoveryURL('wss://relay.example/wisp/', {
		discovery: 'https://disc.example/wt.json',
	});
	assert.equal(custom, 'https://disc.example/wt.json');
});
