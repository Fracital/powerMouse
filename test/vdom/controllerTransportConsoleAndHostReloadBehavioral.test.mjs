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

const { DEBUG_TRANSPORT_KEY, debugTransportStored, printNote } =
	await loadModule('src/controller/transportConsole.ts');
const { hostReload } = await loadModule('src/controller/hostReload.ts');

describe('src/controller/transportConsole', () => {
	test('reads debug flag from localStorage safely and routes info/warn notes to console', () => {
		assert.equal(DEBUG_TRANSPORT_KEY, 'stomp:debug-transport');
		assert.equal(debugTransportStored(), false);

		const origStorage = globalThis.localStorage;
		const origInfo = console.info;
		const origWarn = console.warn;
		const logged = [];
		try {
			Object.defineProperty(globalThis, 'localStorage', {
				configurable: true,
				value: { getItem: (k) => (k === DEBUG_TRANSPORT_KEY ? '1' : null) },
			});
			assert.equal(debugTransportStored(), true);

			Object.defineProperty(globalThis, 'localStorage', {
				configurable: true,
				value: {
					getItem() {
						throw new Error('blocked');
					},
				},
			});
			assert.equal(debugTransportStored(), false);

			console.info = (t) => logged.push(['info', t]);
			console.warn = (t) => logged.push(['warn', t]);
			printNote({ level: 'info', text: 'connected' });
			printNote({ level: 'warn', text: 'retry' });
			assert.deepEqual(logged, [
				['info', 'connected'],
				['warn', 'retry'],
			]);
		} finally {
			console.info = origInfo;
			console.warn = origWarn;
			if (origStorage === undefined) delete globalThis.localStorage;
			else {
				Object.defineProperty(globalThis, 'localStorage', {
					configurable: true,
					value: origStorage,
				});
			}
		}
	});
});

describe('src/controller/hostReload', () => {
	test('resolves to undefined outside a browser document', async () => {
		assert.equal(await hostReload(), undefined);
	});
});
