import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-wt-carrier-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						CARRIER_LOST,
						discoveryURL,
						firstStartMs,
						relayPlan,
						watchCarrier,
					} from './src/transport/wispWebTransport.ts';
					export {
						ALIVE,
						ALIVE_MS,
						CARRIER_HOST_NAME,
						CARRIER_HOST_RPC,
						END,
						GONE_MS,
						LEFT,
						PAGE_ALIVE,
						PAGE_GONE_MS,
						READY_MS,
						RIDER_WINDOW,
						WATCH,
						askCarrierHost,
						poolHost,
						startCarrierHost,
					} from './src/transport/carrierClient.ts';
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

test('wispWebTransport exports relayPlan, discoveryURL, firstStartMs, CARRIER_LOST, and watchCarrier', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.CARRIER_LOST, 'WebTransportCarrierLost');
		assert.equal(mod.firstStartMs(1200), 480);
		assert.equal(mod.firstStartMs(2500), 1000);

		const discoveryPlan = mod.relayPlan('wss://relay.example/wisp/', {
			discovery: '/custom/wt.json',
		});
		assert.deepEqual(discoveryPlan, {
			key: 'https://relay.example/custom/wt.json',
			discovery: 'https://relay.example/custom/wt.json',
		});
		assert.equal(
			mod.discoveryURL('wss://relay.example/wisp/', {
				discovery: '/custom/wt.json',
			}),
			'https://relay.example/custom/wt.json',
		);

		const directPlan = mod.relayPlan('wss://relay.example/wisp/', {
			url: 'https://edge.example/wt',
		});
		assert.deepEqual(directPlan, {
			key: 'https://edge.example/wt',
			direct: 'https://edge.example/wt',
		});
		assert.equal(
			mod.discoveryURL('wss://relay.example/wisp/', {
				url: 'https://edge.example/wt',
			}),
			undefined,
		);

		const derivedPlan = mod.relayPlan('wss://relay.example/keyed/', {});
		assert.deepEqual(derivedPlan, {
			key: 'wisp wss://relay.example/keyed/',
			discovery: 'https://relay.example/webtransport.json',
			direct: 'https://relay.example/keyed/',
			derived: true,
		});

		const wsPlan = mod.relayPlan('ws://127.0.0.1:8080/wisp/', {});
		assert.deepEqual(wsPlan, {
			key: 'wisp ws://127.0.0.1:8080/wisp/',
			discovery: 'http://127.0.0.1:8080/webtransport.json',
		});

		const seen = [];
		const unwatch = mod.watchCarrier((info) => seen.push(info));
		assert.equal(typeof unwatch, 'function');
		unwatch();
		assert.equal(seen.length, 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('carrierClient constants and no-host fallbacks behave cleanly', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.CARRIER_HOST_NAME, 'stomp-carrier');
		assert.equal(mod.CARRIER_HOST_RPC, 'stomp-carrier-host');
		assert.equal(mod.ALIVE_MS, 2000);
		assert.equal(mod.GONE_MS, 8000);
		assert.equal(mod.PAGE_GONE_MS, 150000);
		assert.equal(mod.READY_MS, 1500);
		assert.equal(mod.ALIVE, 'alive');
		assert.equal(mod.PAGE_ALIVE, 'alive page');
		assert.equal(mod.END, 'end');
		assert.equal(mod.RIDER_WINDOW, 4 * 1024 * 1024);
		assert.equal(mod.LEFT, 'left');
		assert.equal(mod.WATCH, 'stomp-carrier-watch');

		assert.equal(mod.poolHost(), null);
		assert.equal(
			mod.startCarrierHost(new URL('https://host.example/worker.js')),
			null,
		);
		const asked = await mod.askCarrierHost(
			{
				wisp: 'wss://relay.example/wisp/',
				first: {},
				webTransport: null,
			},
			50,
		);
		assert.equal(asked, null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
