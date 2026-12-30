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

test('shields normalizes hosts, merges patches, skips malformed replace entries, and pushes updates', async () => {
	const { DEFAULT_SHIELDS, createShields } = await loadModule(
		'src/controller/shields.ts',
	);

	const pushes = [];
	const changes = [];
	const shields = createShields(
		(list) => pushes.push(list),
		(host, state) => changes.push([host, state]),
	);

	assert.equal(shields.has('EXAMPLE.COM'), false);
	assert.deepEqual(shields.get('EXAMPLE.COM'), {
		...DEFAULT_SHIELDS,
		host: 'example.com',
	});

	const updated = shields.set('Example.COM', { mode: 'strict', forget: true });
	assert.equal(updated.host, 'example.com');
	assert.equal(updated.mode, 'strict');
	assert.equal(updated.forget, true);
	assert.equal(updated.enabled, true);
	assert.equal(shields.has('example.com'), true);
	assert.equal(pushes.length, 1);
	assert.equal(changes.length, 1);
	assert.equal(changes[0][0], 'example.com');

	// replace() ignores null/non-object/empty-host entries and replaces existing map
	shields.replace([
		null,
		{},
		{ host: '' },
		{ host: 'OTHER.Example', blockScripts: true },
	]);
	assert.equal(shields.has('example.com'), false);
	assert.equal(shields.has('other.example'), true);
	assert.equal(shields.get('other.example').blockScripts, true);
	assert.equal(shields.all().length, 1);
	assert.equal(pushes.length, 2);
});

test('colorScheme resolves element color-scheme, multi-token fallback, matchMedia, and schemeOf', async () => {
	const { frameColorScheme, schemeOf } = await loadModule(
		'src/controller/colorScheme.ts',
	);

	assert.equal(schemeOf('light'), 'light');
	assert.equal(schemeOf('dark'), 'dark');
	assert.equal(schemeOf('system'), undefined);
	assert.equal(schemeOf(null), undefined);

	const makeEl = (colorScheme, prefersDark = false) => ({
		ownerDocument: {
			defaultView: {
				getComputedStyle: () => ({ colorScheme }),
				matchMedia: () => ({ matches: prefersDark }),
			},
		},
	});

	assert.equal(frameColorScheme(makeEl('dark', false)), 'dark');
	assert.equal(frameColorScheme(makeEl('light', true)), 'light');
	assert.equal(frameColorScheme(makeEl('only dark', false)), 'dark');
	assert.equal(frameColorScheme(makeEl('light dark', true)), 'dark');
	assert.equal(frameColorScheme(makeEl('normal', false)), 'light');
	assert.equal(frameColorScheme(makeEl('normal', true)), 'dark');
	assert.equal(frameColorScheme({}), 'light');
});

test('transportConsole reads DEBUG_TRANSPORT_KEY safely and prints info/warn notes', async () => {
	const { DEBUG_TRANSPORT_KEY, debugTransportStored, printNote } =
		await loadModule('src/controller/transportConsole.ts');

	assert.equal(DEBUG_TRANSPORT_KEY, 'stomp:debug-transport');
	const prevStorage = globalThis.localStorage;
	const prevInfo = console.info;
	const prevWarn = console.warn;
	const logs = [];
	try {
		globalThis.localStorage = {
			getItem: (k) => (k === DEBUG_TRANSPORT_KEY ? '1' : null),
		};
		assert.equal(debugTransportStored(), true);
		globalThis.localStorage = {
			getItem: () => {
				throw new Error('blocked');
			},
		};
		assert.equal(debugTransportStored(), false);

		console.info = (t) => logs.push(['info', t]);
		console.warn = (t) => logs.push(['warn', t]);
		printNote({ level: 'info', text: 'ok' });
		printNote({ level: 'warn', text: 'bad' });
		assert.deepEqual(logs, [
			['info', 'ok'],
			['warn', 'bad'],
		]);
	} finally {
		if (prevStorage === undefined) delete globalThis.localStorage;
		else globalThis.localStorage = prevStorage;
		console.info = prevInfo;
		console.warn = prevWarn;
	}
});
