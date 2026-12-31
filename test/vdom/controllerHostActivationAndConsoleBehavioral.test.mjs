import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-ctrl-act-console-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outAct = join(outDir, 'hostActivation.mjs');
	const outConsole = join(outDir, 'transportConsole.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/controller/hostActivation.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outAct,
		}),
		esbuild.build({
			entryPoints: ['src/controller/transportConsole.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outConsole,
		}),
	]);
	const [act, tc] = await Promise.all([
		import(pathToFileURL(outAct).href),
		import(pathToFileURL(outConsole).href),
	]);
	return {
		act,
		tc,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('controller hostActivation and transportConsole behavioral', async () => {
	const { act, tc, cleanup } = await loadModules();
	const prevWindow = globalThis.window;
	const prevLocalStorage = globalThis.localStorage;
	const prevInfo = console.info;
	const prevWarn = console.warn;
	try {
		// transportConsole: debugTransportStored & printNote
		assert.equal(tc.DEBUG_TRANSPORT_KEY, 'stomp:debug-transport');
		Object.defineProperty(globalThis, 'localStorage', {
			value: { getItem: (k) => (k === tc.DEBUG_TRANSPORT_KEY ? '1' : null) },
			configurable: true,
		});
		assert.equal(tc.debugTransportStored(), true);
		Object.defineProperty(globalThis, 'localStorage', {
			value: { getItem: () => '0' },
			configurable: true,
		});
		assert.equal(tc.debugTransportStored(), false);
		Object.defineProperty(globalThis, 'localStorage', {
			value: {
				getItem: () => {
					throw new Error('blocked');
				},
			},
			configurable: true,
		});
		assert.equal(tc.debugTransportStored(), false);

		const infos = [];
		const warns = [];
		console.info = (msg) => infos.push(msg);
		console.warn = (msg) => warns.push(msg);
		tc.printNote({ level: 'info', text: 'hello info' });
		tc.printNote({ level: 'warn', text: 'hello warn' });
		assert.deepEqual(infos, ['hello info']);
		assert.deepEqual(warns, ['hello warn']);

		// hostActivation: markHostInput walks nested frames and skips self/cross-origin
		const calls = [];
		const grandChild = { length: 0 };
		grandChild.__client = {
			global: grandChild,
			markActivation: (client, fromHost, now) => {
				calls.push(['grand', client === grandChild.__client, fromHost, now]);
			},
		};
		const child = { length: 1, 0: grandChild };
		child.__client = {
			global: child,
			markActivation: (client, fromHost, now) => {
				calls.push(['child', client === child.__client, fromHost, now]);
			},
		};
		const crossOrigin = {};
		Object.defineProperty(crossOrigin, '__client', {
			get() {
				throw new Error('SecurityError');
			},
		});
		Object.defineProperty(crossOrigin, 'length', {
			get() {
				throw new Error('SecurityError');
			},
		});
		const listeners = new Map();
		const hostWin = {
			length: 2,
			0: child,
			1: crossOrigin,
			addEventListener(type, fn) {
				listeners.set(type, fn);
			},
		};
		globalThis.window = hostWin;

		act.markHostInput(hostWin, '__client', 12345);
		assert.deepEqual(calls, [
			['child', true, true, 12345],
			['grand', true, true, 12345],
		]);

		// watchHostInput ignores untrusted, Escape, and non-mouse pointerdown, triggers on trusted keydown
		calls.length = 0;
		const alsoTimes = [];
		act.watchHostInput('__client', (now) => {
			alsoTimes.push(now);
			throw new Error('ignored');
		});
		listeners.get('keydown')({ type: 'keydown', isTrusted: false, key: 'a' });
		listeners.get('keydown')({
			type: 'keydown',
			isTrusted: true,
			key: 'Escape',
		});
		listeners.get('pointerdown')({
			type: 'pointerdown',
			isTrusted: true,
			pointerType: 'touch',
		});
		assert.equal(calls.length, 0);
		assert.equal(alsoTimes.length, 0);

		listeners.get('keydown')({ type: 'keydown', isTrusted: true, key: 'a' });
		assert.equal(calls.length, 2);
		assert.equal(alsoTimes.length, 1);
	} finally {
		if (prevWindow === undefined) delete globalThis.window;
		else globalThis.window = prevWindow;
		if (prevLocalStorage === undefined) delete globalThis.localStorage;
		else
			Object.defineProperty(globalThis, 'localStorage', {
				value: prevLocalStorage,
				configurable: true,
			});
		console.info = prevInfo;
		console.warn = prevWarn;
		cleanup();
	}
});
