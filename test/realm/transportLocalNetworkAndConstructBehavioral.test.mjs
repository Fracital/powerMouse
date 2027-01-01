import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					getHolyWispRuntimeCandidates,
					defaultIsPidAlive,
					discoverHolyWispRuntime,
					normalizeHostname,
					isLoopbackHost,
					parseHostsFile,
					HolyWispControlClient,
				} from './src/transport/localNetwork.ts';
				export { transportName, resolveHttp3 } from './src/transport/construct.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('localNetwork: getHolyWispRuntimeCandidates honors platform and env order', async () => {
	const { getHolyWispRuntimeCandidates } = await loadModules();

	assert.deepEqual(
		getHolyWispRuntimeCandidates({
			platform: 'linux',
			homeDir: '/home/u',
			env: {
				HOLYWISP_RUNTIME_FILE: '/custom/runtime.json',
				XDG_RUNTIME_DIR: '/run/user/1000',
			},
		}),
		[
			'/custom/runtime.json',
			'/run/user/1000/holywisp/runtime.json',
			'/run/holywisp/runtime.json',
			'/home/u/.local/state/holywisp/runtime.json',
		],
	);

	assert.deepEqual(
		getHolyWispRuntimeCandidates({
			platform: 'darwin',
			homeDir: '/Users/u',
			env: {},
		}),
		['/Users/u/Library/Application Support/holywisp/runtime.json'],
	);

	assert.deepEqual(
		getHolyWispRuntimeCandidates({
			platform: 'win32',
			homeDir: 'C:\\Users\\u',
			env: {},
		}),
		['C:\\Users\\u\\AppData\\Local\\holywisp\\runtime.json'],
	);
});

test('localNetwork: normalizeHostname, isLoopbackHost, parseHostsFile, and defaultIsPidAlive', async () => {
	const {
		normalizeHostname,
		isLoopbackHost,
		parseHostsFile,
		defaultIsPidAlive,
	} = await loadModules();

	assert.equal(normalizeHostname(' [::1] '), '::1');
	assert.equal(normalizeHostname('LOCALHOST.'), 'localhost');

	assert.equal(isLoopbackHost('localhost'), true);
	assert.equal(isLoopbackHost('app.localhost'), true);
	assert.equal(isLoopbackHost('127.0.0.1'), true);
	assert.equal(isLoopbackHost('127.42.1.9'), true);
	assert.equal(isLoopbackHost('::1'), true);
	assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
	assert.equal(isLoopbackHost('128.0.0.1'), false);
	assert.equal(isLoopbackHost('example.com'), false);

	assert.deepEqual(
		parseHostsFile(
			'# comment\n127.0.0.1 localhost App.Local. # inline\r\n::1 ip6-localhost\nmalformed\n',
		),
		[
			{ host: 'localhost', ip: '127.0.0.1' },
			{ host: 'app.local', ip: '127.0.0.1' },
			{ host: 'ip6-localhost', ip: '::1' },
		],
	);

	assert.equal(defaultIsPidAlive(0), false);
	assert.equal(defaultIsPidAlive(-5), false);
	assert.equal(defaultIsPidAlive(process.pid), true);
});

test('localNetwork: discoverHolyWispRuntime and HolyWispControlClient', async () => {
	const { discoverHolyWispRuntime, HolyWispControlClient } =
		await loadModules();

	const found = await discoverHolyWispRuntime({
		platform: 'linux',
		homeDir: '/home/u',
		env: { HOLYWISP_RUNTIME_FILE: '/tmp/hw.json' },
		readFile: (p) =>
			p === '/tmp/hw.json'
				? JSON.stringify({
						v: 1,
						pid: 123,
						version: '1.0.0',
						ws_url: 'ws://127.0.0.1:8080/wisp/',
						auth_token: 'secret',
					})
				: null,
		isPidAlive: (pid) => pid === 123,
		fetch: async (url) => {
			assert.equal(url, 'http://127.0.0.1:8080/health');
			return new Response('ok', { status: 200 });
		},
	});
	assert.ok(found);
	assert.equal(found.source, 'env-file');
	assert.equal(found.httpUrl, 'http://127.0.0.1:8080');
	assert.equal(found.authToken, 'secret');

	const requests = [];
	const client = new HolyWispControlClient({
		baseUrl: 'http://127.0.0.1:8080/_hw/',
		authToken: 'tok',
		fetch: async (url, init) => {
			requests.push({
				url,
				method: init.method,
				auth: init.headers.authorization,
			});
			if (url.endsWith('/_hw/info')) {
				return new Response(JSON.stringify({ version: '1.0.0' }), {
					status: 200,
				});
			}
			return new Response(
				JSON.stringify({ hosts: [{ host: 'a.test', ip: '127.0.0.1' }] }),
				{
					status: 200,
				},
			);
		},
	});
	assert.equal((await client.getInfo()).version, '1.0.0');
	assert.deepEqual(await client.listHosts(), [
		{ host: 'a.test', ip: '127.0.0.1' },
	]);
	assert.equal(requests[0].auth, 'Bearer tok');
});

test('construct: transportName strips dist/index/-transport and resolveHttp3 resolves module URL', async () => {
	const { transportName, resolveHttp3 } = await loadModules();

	assert.equal(
		transportName(
			'https://cdn.example/@mercuryworkshop/epoxy-transport/dist/index.mjs',
		),
		'epoxy',
	);
	assert.equal(transportName('/assets/libcurl-transport.js'), 'libcurl');
	assert.equal(transportName('/'), 'transport');

	const resolved = resolveHttp3(
		{
			module: 'https://host.example/stomp/epoxy.mjs',
			http3: { module: 'h3/stomp_h3.js' },
		},
		'https://host.example/app/page',
	);
	assert.equal(
		resolved.http3.module,
		'https://host.example/app/h3/stomp_h3.js',
	);
});
