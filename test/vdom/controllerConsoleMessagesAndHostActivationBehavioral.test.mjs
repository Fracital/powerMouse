import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('controller/transportConsole: reads debug flag and routes info/warn notes', async () => {
	const { DEBUG_TRANSPORT_KEY, debugTransportStored, printNote } =
		await bundleAndImport('src/controller/transportConsole.ts');
	assert.equal(DEBUG_TRANSPORT_KEY, 'stomp:debug-transport');

	const savedLS = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
	const savedInfo = console.info;
	const savedWarn = console.warn;
	const infoLines = [];
	const warnLines = [];
	console.info = (msg) => infoLines.push(msg);
	console.warn = (msg) => warnLines.push(msg);
	try {
		Object.defineProperty(globalThis, 'localStorage', {
			value: {
				getItem: (k) => (k === DEBUG_TRANSPORT_KEY ? '1' : null),
			},
			configurable: true,
			writable: true,
		});
		assert.equal(debugTransportStored(), true);

		Object.defineProperty(globalThis, 'localStorage', {
			value: { getItem: () => '0' },
			configurable: true,
			writable: true,
		});
		assert.equal(debugTransportStored(), false);

		Object.defineProperty(globalThis, 'localStorage', {
			value: {
				getItem: () => {
					throw new Error('blocked');
				},
			},
			configurable: true,
			writable: true,
		});
		assert.equal(debugTransportStored(), false);

		printNote({ level: 'info', text: '[net] ok' });
		printNote({ level: 'warn', text: '[wisp] lost' });
		assert.deepEqual(infoLines, ['[net] ok']);
		assert.deepEqual(warnLines, ['[wisp] lost']);
	} finally {
		console.info = savedInfo;
		console.warn = savedWarn;
		if (savedLS) Object.defineProperty(globalThis, 'localStorage', savedLS);
		else delete globalThis.localStorage;
	}
});

test('controller/messages: exports stable RPC and error constants', async () => {
	const mod = await bundleAndImport('src/controller/messages.ts');
	assert.equal(mod.REMOTE_RPC, 'stomp-remote');
	assert.equal(mod.STORAGE_BLOCKED, 'StorageBlockedError');
	assert.equal(mod.EMBEDDER_REFUSED, 'EmbedderRefusedError');
	assert.equal(mod.CONTROLLER_FRAME_ERROR, 'ControllerFrameError');
	assert.equal(mod.FRAME_HELLO, '$stomp$frameHello');
	assert.equal(mod.FRAME_REFUSED, '$stomp$frameRefused');
});

test('controller/hostActivation: markHostInput walks nested frames and tolerates cross-origin errors', async () => {
	const { markHostInput } = await bundleAndImport(
		'src/controller/hostActivation.ts',
	);
	const savedWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const hostWin = { length: 0 };
	Object.defineProperty(globalThis, 'window', {
		value: hostWin,
		configurable: true,
		writable: true,
	});
	try {
		const calls = [];
		const makeClient = (win, label) => ({
			global: win,
			markActivation(c, isHost, now) {
				calls.push({ label, sameClient: c === this, isHost, now });
			},
		});

		const grandChild = { length: 0 };
		grandChild.__stomp = makeClient(grandChild, 'grand');
		const child = { length: 1, 0: grandChild };
		child.__stomp = makeClient(child, 'child');
		const crossOrigin = {
			get __stomp() {
				throw new Error('SecurityError');
			},
			get length() {
				throw new Error('SecurityError');
			},
		};
		const rootWin = { length: 3, 0: child, 1: crossOrigin, 2: hostWin };

		markHostInput(rootWin, '__stomp', 12345);
		assert.deepEqual(calls, [
			{ label: 'child', sameClient: true, isHost: true, now: 12345 },
			{ label: 'grand', sameClient: true, isHost: true, now: 12345 },
		]);
	} finally {
		if (savedWin) Object.defineProperty(globalThis, 'window', savedWin);
		else delete globalThis.window;
	}
});
