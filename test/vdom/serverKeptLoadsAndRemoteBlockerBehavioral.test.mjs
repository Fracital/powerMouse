import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { noteKeptLoad, keptLoads, registerKeptLoads } = await loadModule(
	'src/server/keptLoads.ts',
);
const { serveBlocker, RemoteBlocker } = await loadModule(
	'src/server/remoteBlocker.ts',
);

describe('src/server/keptLoads', () => {
	test('records kept script deliveries by fragment-stripped URL and registers /timing/kept', () => {
		const router = { routes: new Map() };
		registerKeptLoads(router);
		assert.equal(router.routes.size, 1);

		const url = 'https://proxy.example/stomp/k1/js/app.js';
		assert.deepEqual(keptLoads([]), []);
		assert.deepEqual(keptLoads([url]), [[]]);

		noteKeptLoad(`${url}#frag`, 'cache', undefined);
		noteKeptLoad(url, 'network', undefined);

		const [entries] = keptLoads([`${url}#other`, 'https://proxy.example/miss']);
		assert.equal(entries.length, 2);
		assert.equal(entries[0][1], 'cache');
		assert.equal(entries[1][1], 'network');
		assert.deepEqual(keptLoads(['https://proxy.example/miss'])[0], []);
	});
});

describe('src/server/remoteBlocker', () => {
	test('proxies decide, socket, documentCsp, classIds, and cached decide calls over MessageChannel', async () => {
		let decideCalls = 0;
		const engine = {
			ready: true,
			sdkShimsEnabled: true,
			replaceOptions: null,
			settled: async () => true,
			decide: () => {
				decideCalls++;
				return { action: 'block', rule: 'ads' };
			},
			socket: () => true,
			cosmeticResources: () => null,
			documentCsp: () => "default-src 'self'",
			classIds: (classes, ids) => [...classes, ...ids],
		};

		const { port1, port2 } = new MessageChannel();
		serveBlocker(port1, () => engine);
		const remote = new RemoteBlocker();
		remote.bind(port2);

		try {
			assert.equal(await remote.settled(), true);
			const req = {
				url: 'https://ads.example/s.js',
				source: 'https://site.example/',
				destination: 'script',
				method: 'GET',
				navigation: false,
				topLevel: false,
				ping: false,
				firstParty: false,
			};
			assert.deepEqual(await remote.decide(req), {
				action: 'block',
				rule: 'ads',
			});
			assert.deepEqual(await remote.decide(req), {
				action: 'block',
				rule: 'ads',
			});
			assert.equal(decideCalls, 1);
			assert.equal(remote.sdkShimsEnabled, true);
			assert.equal(
				await remote.socket('wss://ads.example/ws', 'https://site.example/'),
				true,
			);
			assert.equal(
				await remote.documentCsp('https://site.example/', null),
				"default-src 'self'",
			);
			assert.deepEqual(await remote.classIds(['ad'], ['banner'], []), [
				'ad',
				'banner',
			]);
		} finally {
			port1.close();
			port2.close();
		}
	});
});
