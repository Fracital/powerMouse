import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('apart outOfReach distinguishes null, accessible, and cross-origin throwing windows', async () => {
	const { outOfReach, publishCore } = await loadModule(
		'src/controller/apart.ts',
	);
	assert.equal(outOfReach(null), false);
	assert.equal(outOfReach(undefined), false);
	assert.equal(outOfReach({ document: {} }), false);
	assert.equal(
		outOfReach({
			get document() {
				throw new Error('SecurityError');
			},
		}),
		true,
	);

	// publishCore ignores empty client key.
	assert.doesNotThrow(() => publishCore(undefined, {}));
});

test('transportConsole reads verbose flag safely and routes info/warn notes', async () => {
	const { DEBUG_TRANSPORT_KEY, debugTransportStored, printNote } =
		await loadModule('src/controller/transportConsole.ts');

	const origLocalStorage = globalThis.localStorage;
	const origInfo = console.info;
	const origWarn = console.warn;
	const infos = [];
	const warns = [];
	try {
		Object.defineProperty(globalThis, 'localStorage', {
			value: {
				getItem: (k) => (k === DEBUG_TRANSPORT_KEY ? '1' : null),
			},
			configurable: true,
		});
		assert.equal(debugTransportStored(), true);

		Object.defineProperty(globalThis, 'localStorage', {
			get() {
				throw new Error('blocked');
			},
			configurable: true,
		});
		assert.equal(debugTransportStored(), false);

		console.info = (msg) => infos.push(msg);
		console.warn = (msg) => warns.push(msg);
		printNote({ level: 'info', text: 'connected' });
		printNote({ level: 'warn', text: 'retrying' });
		assert.deepEqual(infos, ['connected']);
		assert.deepEqual(warns, ['retrying']);
	} finally {
		console.info = origInfo;
		console.warn = origWarn;
		if (origLocalStorage === undefined) {
			delete globalThis.localStorage;
		} else {
			Object.defineProperty(globalThis, 'localStorage', {
				value: origLocalStorage,
				configurable: true,
			});
		}
	}
});
