import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	discoverHolyWispRuntime,
	getHolyWispRuntimeCandidates,
	HolyWispControlClient,
	isLoopbackHost,
	LoopbackRouter,
	parseHostsFile,
	runCli,
	STOMP_CLI_VERSION,
	UnifiedHostsTable,
} from '../../dist/stomp-cli.mjs';

function makeCaptureIO(overrides = {}) {
	let stdout = '';
	let stderr = '';
	return {
		io: {
			stdout(text) {
				stdout += text;
			},
			stderr(text) {
				stderr += text;
			},
			cwd() {
				return overrides.cwd ?? process.cwd();
			},
			env: overrides.env ?? { ...process.env },
		},
		get stdout() {
			return stdout;
		},
		get stderr() {
			return stderr;
		},
	};
}

async function startMockHolyWispServer(authToken = 'secret-token-123') {
	const hosts = new Map([
		['app.local', { host: 'app.local', ip: '127.0.0.1', source: 'holywisp' }],
	]);
	const listeners = [
		{
			id: 'l-1',
			proto: 'http',
			ip: '127.0.0.1',
			port: 3000,
			owner: 'vibeos-httpd',
		},
		{
			id: 'l-2',
			proto: 'tcp',
			ip: '::1',
			port: 5432,
			owner: 'vibeos-db',
		},
	];

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (url.pathname === '/health') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ ok: true }));
			return;
		}
		if (url.pathname.startsWith('/_hw/')) {
			if (authToken && req.headers.authorization !== `Bearer ${authToken}`) {
				res.writeHead(401, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'unauthorized' }));
				return;
			}
			if (url.pathname === '/_hw/info' && req.method === 'GET') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(
					JSON.stringify({
						version: '0.6.0',
						pid: process.pid,
						capabilities: ['wisp', 'hosts', 'listeners'],
					}),
				);
				return;
			}
			if (url.pathname === '/_hw/hosts' && req.method === 'GET') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ hosts: Array.from(hosts.values()) }));
				return;
			}
			if (url.pathname === '/_hw/hosts' && req.method === 'POST') {
				const chunks = [];
				for await (const chunk of req) chunks.push(chunk);
				const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
				const entry = {
					host: String(body.host).toLowerCase(),
					ip: String(body.ip),
					source: body.source || 'holywisp',
				};
				hosts.set(entry.host, entry);
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify(entry));
				return;
			}
			if (url.pathname.startsWith('/_hw/hosts/') && req.method === 'DELETE') {
				const target = decodeURIComponent(
					url.pathname.slice('/_hw/hosts/'.length),
				).toLowerCase();
				const deleted = hosts.delete(target);
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ ok: true, deleted }));
				return;
			}
			if (url.pathname === '/_hw/listeners' && req.method === 'GET') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ listeners }));
				return;
			}
		}
		res.writeHead(404);
		res.end('not found');
	});

	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;
	const baseUrl = `http://127.0.0.1:${port}`;
	return {
		baseUrl,
		wsUrl: `ws://127.0.0.1:${port}/wisp/`,
		authToken,
		async close() {
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

test('getHolyWispRuntimeCandidates follows Linux, macOS, Windows, vibeOS, and env override order', () => {
	const linux = getHolyWispRuntimeCandidates({
		platform: 'linux',
		homeDir: '/home/alice',
		env: { XDG_RUNTIME_DIR: '/run/user/1000' },
	});
	assert.deepEqual(linux, [
		'/run/user/1000/holywisp/runtime.json',
		'/run/holywisp/runtime.json',
		'/home/alice/.local/state/holywisp/runtime.json',
	]);

	const withOverride = getHolyWispRuntimeCandidates({
		platform: 'linux',
		homeDir: '/home/alice',
		env: {
			HOLYWISP_RUNTIME_FILE: '/custom/hw.json',
			XDG_RUNTIME_DIR: '/run/user/1000',
		},
	});
	assert.equal(withOverride[0], '/custom/hw.json');

	const macos = getHolyWispRuntimeCandidates({
		platform: 'darwin',
		homeDir: '/Users/alice',
		env: {},
	});
	assert.deepEqual(macos, [
		'/Users/alice/Library/Application Support/holywisp/runtime.json',
	]);

	const windows = getHolyWispRuntimeCandidates({
		platform: 'win32',
		homeDir: 'C:\\Users\\alice',
		env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
	});
	assert.deepEqual(windows, [
		'C:\\Users\\alice\\AppData\\Local\\holywisp\\runtime.json',
	]);

	const vibeos = getHolyWispRuntimeCandidates({
		platform: 'vibeos',
		homeDir: '/home/vibe',
		env: {},
	});
	assert.deepEqual(vibeos, [
		'/run/holywisp/runtime.json',
		'/home/vibe/.local/state/holywisp/runtime.json',
	]);
});

test('discoverHolyWispRuntime ignores stale manifests and discovers live runtime', async () => {
	const mock = await startMockHolyWispServer();
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-hw-disc-'));
	try {
		const stalePath = path.join(tmpDir, 'stale.json');
		fs.writeFileSync(
			stalePath,
			JSON.stringify({
				v: 1,
				pid: 9999999,
				version: '0.5.0',
				http_url: mock.baseUrl,
				ws_url: mock.wsUrl,
			}),
		);

		const staleResult = await discoverHolyWispRuntime({
			env: { HOLYWISP_RUNTIME_FILE: stalePath },
			isPidAlive: () => false,
		});
		assert.equal(staleResult, null);

		const unhealthyPath = path.join(tmpDir, 'unhealthy.json');
		fs.writeFileSync(
			unhealthyPath,
			JSON.stringify({
				v: 1,
				pid: process.pid,
				version: '0.6.0',
				http_url: 'http://127.0.0.1:1',
				ws_url: 'ws://127.0.0.1:1/wisp/',
			}),
		);
		const unhealthyResult = await discoverHolyWispRuntime({
			env: { HOLYWISP_RUNTIME_FILE: unhealthyPath },
			timeoutMs: 200,
		});
		assert.equal(unhealthyResult, null);

		const livePath = path.join(tmpDir, 'live.json');
		fs.writeFileSync(
			livePath,
			JSON.stringify({
				v: 1,
				pid: process.pid,
				version: '0.6.0',
				ws_url: mock.wsUrl,
				http_url: mock.baseUrl,
				control_url: mock.baseUrl,
				auth_token: mock.authToken,
				capabilities: ['wisp', 'hosts', 'listeners'],
			}),
		);
		const liveResult = await discoverHolyWispRuntime({
			env: { HOLYWISP_RUNTIME_FILE: livePath },
		});
		assert.ok(liveResult);
		assert.equal(liveResult.source, 'env-file');
		assert.equal(liveResult.manifestPath, livePath);
		assert.equal(liveResult.wsUrl, mock.wsUrl);
		assert.equal(liveResult.httpUrl, mock.baseUrl);
		assert.equal(liveResult.controlUrl, mock.baseUrl);
		assert.equal(liveResult.authToken, mock.authToken);
		assert.equal(liveResult.healthy, true);

		const envUrlResult = await discoverHolyWispRuntime({
			env: { HOLYWISP_URL: mock.wsUrl, HOLYWISP_AUTH_TOKEN: mock.authToken },
		});
		assert.ok(envUrlResult);
		assert.equal(envUrlResult.source, 'env-url');
		assert.equal(envUrlResult.wsUrl, mock.wsUrl);
		assert.equal(envUrlResult.httpUrl, mock.baseUrl);
		assert.equal(envUrlResult.authToken, mock.authToken);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
		await mock.close();
	}
});

test('HolyWispControlClient communicates with /_hw/ endpoints using Bearer auth', async () => {
	const mock = await startMockHolyWispServer('tok-xyz');
	try {
		const badClient = new HolyWispControlClient({
			baseUrl: mock.baseUrl,
			authToken: 'wrong-token',
		});
		await assert.rejects(() => badClient.getInfo(), /401/);

		const client = new HolyWispControlClient({
			baseUrl: mock.baseUrl,
			authToken: 'tok-xyz',
		});
		const info = await client.getInfo();
		assert.equal(info.version, '0.6.0');
		assert.deepEqual(info.capabilities, ['wisp', 'hosts', 'listeners']);

		const initialHosts = await client.listHosts();
		assert.equal(initialHosts.length, 1);
		assert.equal(initialHosts[0].host, 'app.local');

		await client.upsertHost('vibe.local', '127.0.0.1', 'stomp');
		const afterAdd = await client.listHosts();
		assert.equal(afterAdd.length, 2);
		assert.ok(
			afterAdd.some((h) => h.host === 'vibe.local' && h.ip === '127.0.0.1'),
		);

		const del = await client.deleteHost('vibe.local');
		assert.equal(del.ok, true);
		assert.equal(del.deleted, true);

		const listeners = await client.listListeners();
		assert.equal(listeners.length, 2);
		assert.equal(listeners[0].port, 3000);
		assert.equal(listeners[1].ip, '::1');
	} finally {
		await mock.close();
	}
});

test('parseHostsFile, isLoopbackHost, and UnifiedHostsTable enforce vibeos > holywisp > os precedence and monotonic version', () => {
	const parsed = parseHostsFile(`
		# comment line
		127.0.0.1   localhost Local.Test # inline comment
		::1         localhost ip6-localhost
		10.0.0.5    service.internal
	`);
	assert.deepEqual(parsed, [
		{ host: 'localhost', ip: '127.0.0.1' },
		{ host: 'local.test', ip: '127.0.0.1' },
		{ host: 'localhost', ip: '::1' },
		{ host: 'ip6-localhost', ip: '::1' },
		{ host: 'service.internal', ip: '10.0.0.5' },
	]);

	assert.equal(isLoopbackHost('localhost'), true);
	assert.equal(isLoopbackHost('sub.localhost'), true);
	assert.equal(isLoopbackHost('127.0.0.1'), true);
	assert.equal(isLoopbackHost('127.255.0.42'), true);
	assert.equal(isLoopbackHost('::1'), true);
	assert.equal(isLoopbackHost('[::1]'), true);
	assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
	assert.equal(isLoopbackHost('0.0.0.0'), false);
	assert.equal(isLoopbackHost('::'), false);
	assert.equal(isLoopbackHost('192.168.1.10'), false);
	assert.equal(isLoopbackHost('example.com'), false);

	const table = new UnifiedHostsTable();
	assert.equal(table.version, 0);

	table.loadHostsFileText('10.0.0.1 api.dev\n10.0.0.2 db.dev', 'os');
	assert.equal(table.version, 1);
	assert.equal(table.resolve('API.DEV'), '10.0.0.1');

	table.set('api.dev', '10.0.0.99', 'holywisp');
	assert.equal(table.version, 2);
	assert.deepEqual(table.resolveDetailed('api.dev'), {
		host: 'api.dev',
		ip: '10.0.0.99',
		source: 'holywisp',
	});

	table.set('api.dev', '127.0.0.1', 'vibeos');
	assert.equal(table.version, 3);
	assert.deepEqual(table.resolveDetailed('api.dev'), {
		host: 'api.dev',
		ip: '127.0.0.1',
		source: 'vibeos',
	});

	table.delete('api.dev', 'vibeos');
	assert.equal(table.version, 4);
	assert.deepEqual(table.resolveDetailed('api.dev'), {
		host: 'api.dev',
		ip: '10.0.0.99',
		source: 'holywisp',
	});

	const all = table.entries();
	assert.equal(all.length, 2);
	assert.deepEqual(table.toRecord(), {
		'api.dev': '10.0.0.99',
		'db.dev': '10.0.0.2',
	});
});

test('LoopbackRouter enforces reuseAddr/exclusiveAddrUse, matches IPv4/IPv6, and preserves Host header in dispatchHttp', async () => {
	const router = new LoopbackRouter();
	let seenHost = null;

	const b1 = router.bind({
		proto: 'http',
		ip: '127.0.0.1',
		port: 8080,
		owner: 'app-v1',
		httpHandler: async (req) => {
			seenHost = req.headers.Host || req.headers.host || null;
			return new Response(`hello ${seenHost}`, { status: 200 });
		},
	});
	assert.equal(router.listListeners().length, 1);

	// Duplicate without reuseAddr fails with EADDRINUSE.
	assert.throws(
		() =>
			router.bind({
				proto: 'http',
				ip: '127.0.0.1',
				port: 8080,
			}),
		(err) => err && err.code === 'EADDRINUSE',
	);

	// Exclusive bind on overlapping wildcard fails with EADDRINUSE.
	assert.throws(
		() =>
			router.bind({
				proto: 'http',
				ip: '0.0.0.0',
				port: 8080,
				exclusiveAddrUse: true,
			}),
		(err) => err && err.code === 'EADDRINUSE',
	);

	// IPv6 ::1 on same port succeeds independently.
	const b6 = router.bind({
		proto: 'http',
		ip: '::1',
		port: 8080,
		reuseAddr: true,
		httpHandler: async () => new Response('ipv6-ok', { status: 200 }),
	});
	assert.equal(router.listListeners().length, 2);

	// Co-bind with reuseAddr succeeds.
	const b6b = router.bind({
		proto: 'http',
		ip: '::1',
		port: 8080,
		reuseAddr: true,
		httpHandler: async () => new Response('ipv6-v2', { status: 200 }),
	});
	assert.equal(router.listListeners().length, 3);

	const hosts = new UnifiedHostsTable();
	hosts.set('myapp.local', '127.0.0.1', 'vibeos');

	const res = await router.dispatchHttp(
		{
			url: 'http://myapp.local:8080/index.html',
			method: 'GET',
			headers: {},
		},
		hosts,
	);
	assert.ok(res);
	assert.equal(res.status, 200);
	assert.equal(seenHost, 'myapp.local:8080');
	assert.equal(await res.text(), 'hello myapp.local:8080');

	const res6 = await router.dispatchHttp(
		{
			url: 'http://[::1]:8080/',
			method: 'GET',
			headers: {},
		},
		hosts,
	);
	assert.ok(res6);
	assert.equal(await res6.text(), 'ipv6-v2');

	assert.equal(router.unlisten(b1.id), true);
	assert.equal(router.unlisten(b6.id), true);
	assert.equal(router.unlisten(b6b.id), true);
	assert.equal(router.listListeners().length, 0);
});

test('stomp CLI --version --json, runtime, hosts, listeners, and install commands work cleanly', async () => {
	const verCap = makeCaptureIO();
	assert.equal(await runCli(['--version', '--json'], verCap.io), 0);
	const verJson = JSON.parse(verCap.stdout);
	assert.equal(verJson.name, 'stomp');
	assert.equal(verJson.version, STOMP_CLI_VERSION);
	assert.equal(typeof verJson.bin, 'string');
	assert.equal(typeof verJson.webview_available, 'boolean');
	assert.deepEqual(verJson.capabilities, [
		'webview',
		'driver',
		'screenshot',
		'eval',
		'bench',
		'test',
		'suite',
		'runtime-attach',
		'loopback',
		'hosts',
	]);

	const verSubCap = makeCaptureIO();
	assert.equal(await runCli(['version', '--json'], verSubCap.io), 0);
	assert.equal(JSON.parse(verSubCap.stdout).name, 'stomp');

	// Offline runtime & listeners commands
	const offlineEnv = {
		HOLYWISP_RUNTIME_FILE: '/nonexistent/holywisp-test-runtime.json',
		XDG_RUNTIME_DIR: '/nonexistent/xdg',
		HOME: '/nonexistent/home',
	};
	const offRt = makeCaptureIO({ env: offlineEnv });
	assert.equal(await runCli(['runtime', '--json'], offRt.io), 0);
	assert.equal(JSON.parse(offRt.stdout).running, false);

	const offList = makeCaptureIO({ env: offlineEnv });
	assert.equal(await runCli(['listeners', '--json'], offList.io), 0);
	assert.deepEqual(JSON.parse(offList.stdout), {
		running: false,
		listeners: [],
	});

	const offHostsAdd = makeCaptureIO({ env: offlineEnv });
	assert.equal(
		await runCli(['hosts', 'add', 'foo.local', '127.0.0.1'], offHostsAdd.io),
		1,
	);
	assert.match(offHostsAdd.stderr, /not running/i);

	// Live mock holyWisp server + runtime.json
	const mock = await startMockHolyWispServer('cli-secret');
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-cli-net-'));
	try {
		const runtimeFile = path.join(tmpDir, 'runtime.json');
		fs.writeFileSync(
			runtimeFile,
			JSON.stringify({
				v: 1,
				pid: process.pid,
				version: '0.6.0',
				ws_url: mock.wsUrl,
				http_url: mock.baseUrl,
				control_url: mock.baseUrl,
				auth_token: mock.authToken,
				capabilities: ['wisp', 'hosts', 'listeners'],
			}),
		);
		const liveEnv = { ...process.env, HOLYWISP_RUNTIME_FILE: runtimeFile };

		const rtCap = makeCaptureIO({ env: liveEnv });
		assert.equal(await runCli(['runtime', '--json'], rtCap.io), 0);
		const rtJson = JSON.parse(rtCap.stdout);
		assert.equal(rtJson.running, true);
		assert.equal(rtJson.version, '0.6.0');
		assert.equal(rtJson.ws_url, mock.wsUrl);

		const addCap = makeCaptureIO({ env: liveEnv });
		assert.equal(
			await runCli(
				['hosts', 'add', 'demo.vibe', '127.0.0.1', '--json'],
				addCap.io,
			),
			0,
		);
		assert.equal(JSON.parse(addCap.stdout).ok, true);

		const hostsCap = makeCaptureIO({ env: liveEnv });
		assert.equal(await runCli(['hosts', 'list', '--json'], hostsCap.io), 0);
		const hostsJson = JSON.parse(hostsCap.stdout);
		assert.equal(hostsJson.source, 'unified');
		assert.equal(hostsJson.readonly, false);
		assert.ok(
			hostsJson.hosts.some(
				(h) => h.host === 'demo.vibe' && h.ip === '127.0.0.1',
			),
		);

		const rmCap = makeCaptureIO({ env: liveEnv });
		assert.equal(
			await runCli(['hosts', 'remove', 'demo.vibe', '--json'], rmCap.io),
			0,
		);
		assert.equal(JSON.parse(rmCap.stdout).ok, true);

		const listCap = makeCaptureIO({ env: liveEnv });
		assert.equal(await runCli(['listeners', '--json'], listCap.io), 0);
		const listJson = JSON.parse(listCap.stdout);
		assert.equal(listJson.running, true);
		assert.equal(listJson.listeners.length, 2);

		// Test stomp install into a temp prefix
		const prefixDir = path.join(tmpDir, 'prefix');
		const instCap = makeCaptureIO({ env: process.env });
		assert.equal(
			await runCli(['install', '--prefix', prefixDir, '--json'], instCap.io),
			0,
		);
		const instJson = JSON.parse(instCap.stdout);
		assert.equal(instJson.ok, true);
		assert.equal(instJson.prefix, prefixDir);
		assert.equal(fs.existsSync(instJson.bin), true);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
		await mock.close();
	}
});
