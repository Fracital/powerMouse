import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint, platform = 'node') {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform,
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { serveExtensions, RemoteExtensions } = await loadModule(
	'src/server/remoteExtensions.ts',
);
const { probeIsolation } = await loadModule(
	'src/controller/isolationProbe.ts',
	'browser',
);

describe('src/server/remoteExtensions', () => {
	test('proxies shell, script, api, and onChange any updates over MessageChannel', async () => {
		let hasAny = false;
		let changeListener = null;
		let nextScriptResponse = {
			status: 200,
			type: 'text/javascript',
			cache: 'public, max-age=60',
			body: 'console.log(1);',
		};
		let nextApiResponse = {
			status: 200,
			type: 'application/json',
			cache: null,
			body: '{"ok":true}',
		};
		const received = [];

		const served = {
			any: () => hasAny,
			ready: async () => {},
			onChange: (listener) => {
				changeListener = listener;
				return () => {
					changeListener = null;
				};
			},
			shell: async (doc, runtime, access) => {
				received.push(['shell', doc, runtime, access]);
				return { json: '{"entries":[]}', routes: ['extcs/a.js'] };
			},
			script: async (url, origin) => {
				received.push(['script', url, origin]);
				return nextScriptResponse;
			},
			api: async (body, client) => {
				received.push(['api', body, client]);
				return nextApiResponse;
			},
		};

		const { port1, port2 } = new MessageChannel();
		serveExtensions(port1, async () => served);
		const remote = new RemoteExtensions();
		assert.equal(remote.any, true);
		remote.bind(port2);

		try {
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.equal(remote.any, false);
			assert.equal(
				await remote.shell(
					{ url: 'https://site.example/', frameId: 0 },
					'rt',
					'acc',
				),
				null,
			);
			assert.equal(received.length, 0);

			hasAny = true;
			changeListener?.();
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.equal(remote.any, true);

			const shell = await remote.shell(
				{ url: 'https://site.example/', frameId: 0 },
				'rt',
				'acc',
			);
			assert.ok(shell);
			assert.equal(received[0][0], 'shell');
			assert.equal(received[0][2], 'rt');
			assert.equal(received[0][3], 'acc');

			const scriptRes = await remote.script(
				new Request('https://proxy.example/stomp/k1/extcs/a.js'),
				'https://site.example',
			);
			assert.equal(scriptRes.status, 200);
			assert.equal(scriptRes.headers.get('content-type'), 'text/javascript');
			assert.equal(
				scriptRes.headers.get('cache-control'),
				'public, max-age=60',
			);
			assert.equal(await scriptRes.text(), 'console.log(1);');

			nextScriptResponse = {
				status: 204,
				type: 'text/javascript',
				cache: null,
				body: 'ignored',
			};
			const noContent = await remote.script(
				new Request('https://proxy.example/stomp/k1/extcs/empty.js'),
				null,
			);
			assert.equal(noContent.status, 204);
			assert.equal(await noContent.text(), '');

			nextScriptResponse = {
				status: 999,
				type: 'text/javascript',
				cache: null,
				body: 'bad',
			};
			const badScript = await remote.script(
				new Request('https://proxy.example/stomp/k1/extcs/bad.js'),
				null,
			);
			assert.equal(badScript.status, 503);

			const getApi = await remote.api(
				new Request('https://proxy.example/stomp/k1/extapi', { method: 'GET' }),
				'c1',
			);
			assert.equal(getApi.status, 405);

			const postApi = await remote.api(
				new Request('https://proxy.example/stomp/k1/extapi', {
					method: 'POST',
					body: '{"op":"ping"}',
				}),
				'c1',
			);
			assert.equal(postApi.status, 200);
			assert.equal(await postApi.text(), '{"ok":true}');
			assert.deepEqual(received[received.length - 1], [
				'api',
				'{"op":"ping"}',
				'c1',
			]);

			nextApiResponse = null;
			const badApi = await remote.api(
				new Request('https://proxy.example/stomp/k1/extapi', {
					method: 'POST',
					body: '{}',
				}),
				undefined,
			);
			assert.equal(badApi.status, 503);
		} finally {
			port1.close();
			port2.close();
		}
	});
});

describe('src/controller/isolationProbe', () => {
	test('exports probeIsolation and returns null when no DOM mount exists', async () => {
		assert.equal(typeof probeIsolation, 'function');

		const prevDocument = globalThis.document;
		const prevAdd = globalThis.addEventListener;
		const prevRemove = globalThis.removeEventListener;
		const prevIsolated = globalThis.crossOriginIsolated;

		const listeners = new Set();
		Object.defineProperty(globalThis, 'crossOriginIsolated', {
			value: false,
			configurable: true,
		});
		globalThis.addEventListener = (type, fn) => {
			if (type === 'message') listeners.add(fn);
		};
		globalThis.removeEventListener = (type, fn) => {
			if (type === 'message') listeners.delete(fn);
		};
		globalThis.document = {
			body: null,
			documentElement: null,
			createElement: () => ({
				allow: '',
				hidden: false,
				style: {},
				src: '',
				addEventListener() {},
				removeEventListener() {},
				remove() {},
			}),
		};

		try {
			const result = await probeIsolation('/stomp/k1/');
			assert.equal(result, null);
			assert.equal(listeners.size, 0);
		} finally {
			if (prevDocument === undefined) delete globalThis.document;
			else globalThis.document = prevDocument;
			if (prevAdd === undefined) delete globalThis.addEventListener;
			else globalThis.addEventListener = prevAdd;
			if (prevRemove === undefined) delete globalThis.removeEventListener;
			else globalThis.removeEventListener = prevRemove;
			Object.defineProperty(globalThis, 'crossOriginIsolated', {
				value: prevIsolated,
				configurable: true,
			});
		}
	});
});
