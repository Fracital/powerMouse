import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-hist-iso-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { ISOLATION_PROBE } from './src/isolation.ts';
					export { probeIsolation } from './src/controller/isolationProbe.ts';
					export {
						framePath,
						reloadWindow,
						stopWindow,
						tellHardReload,
						tellHardReloads,
					} from './src/controller/history.ts';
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

function installProbeEnv({ crossOriginIsolated, onWorker, onFrame }) {
	const listeners = new Map();
	const add = (type, fn) => {
		const list = listeners.get(type) ?? [];
		list.push(fn);
		listeners.set(type, list);
	};
	const remove = (type, fn) => {
		const list = listeners.get(type);
		if (!list) return;
		const idx = list.indexOf(fn);
		if (idx >= 0) list.splice(idx, 1);
	};
	const dispatchMessage = (source, data) => {
		for (const fn of [...(listeners.get('message') ?? [])]) {
			fn({ source, data });
		}
	};

	const created = [];
	const body = {
		append(frame) {
			created.push(frame);
			queueMicrotask(() => onFrame(frame, dispatchMessage));
		},
	};
	const saved = {
		document: globalThis.document,
		crossOriginIsolated: globalThis.crossOriginIsolated,
		Worker: globalThis.Worker,
		addEventListener: globalThis.addEventListener,
		removeEventListener: globalThis.removeEventListener,
	};
	globalThis.document = {
		body,
		documentElement: body,
		createElement(tag) {
			assert.equal(tag, 'iframe');
			const frameListeners = new Map();
			return {
				src: '',
				allow: '',
				hidden: false,
				style: {},
				contentWindow: {},
				contentDocument: null,
				removed: false,
				addEventListener(type, fn) {
					const list = frameListeners.get(type) ?? [];
					list.push(fn);
					frameListeners.set(type, list);
				},
				removeEventListener(type, fn) {
					const list = frameListeners.get(type);
					if (!list) return;
					const idx = list.indexOf(fn);
					if (idx >= 0) list.splice(idx, 1);
				},
				dispatchLoad() {
					for (const fn of [...(frameListeners.get('load') ?? [])]) fn();
				},
				remove() {
					this.removed = true;
				},
			};
		},
	};
	Object.defineProperty(globalThis, 'crossOriginIsolated', {
		value: crossOriginIsolated,
		configurable: true,
	});
	globalThis.Worker = class FakeWorker {
		constructor(url) {
			this.url = url;
			this.onmessage = null;
			this.onerror = null;
			this.onmessageerror = null;
			this.terminated = false;
			queueMicrotask(() => onWorker?.(this));
		}
		terminate() {
			this.terminated = true;
		}
	};
	globalThis.addEventListener = add;
	globalThis.removeEventListener = remove;
	return {
		created,
		restore() {
			globalThis.document = saved.document;
			Object.defineProperty(globalThis, 'crossOriginIsolated', {
				value: saved.crossOriginIsolated,
				configurable: true,
			});
			globalThis.Worker = saved.Worker;
			globalThis.addEventListener = saved.addEventListener;
			globalThis.removeEventListener = saved.removeEventListener;
		},
	};
}

test('isolationProbe returns Chrome-like engine flags when not cross-origin isolated', async () => {
	const { mod, dir } = await loadModules();
	const env = installProbeEnv({
		crossOriginIsolated: false,
		onWorker: () => assert.fail('worker must not be created when not isolated'),
		onFrame(frame, dispatchMessage) {
			if (frame.src.startsWith('data:text/html,')) {
				const child = {
					location: {
						set href(v) {
							assert.equal(v, 'about:blank');
							queueMicrotask(() =>
								dispatchMessage(frame.contentWindow, {
									[mod.ISOLATION_PROBE]: 2,
								}),
							);
						},
					},
					document: {},
				};
				frame.contentWindow.frames = [child];
				dispatchMessage(frame.contentWindow, {
					[mod.ISOLATION_PROBE]: 1,
				});
				return;
			}
			assert.equal(frame.src, `/stomp/abc/${mod.ISOLATION_PROBE}/d`);
			Object.defineProperty(frame, 'contentDocument', {
				get() {
					throw new Error('SecurityError');
				},
			});
			dispatchMessage(frame.contentWindow, `${mod.ISOLATION_PROBE}true`);
		},
	});
	try {
		const result = await mod.probeIsolation('/stomp/abc/');
		assert.deepEqual(result, {
			credentialless: true,
			permission: true,
			dip: true,
			blank: true,
		});
		assert.equal(env.created.length, 2);
		assert.ok(env.created.every((f) => f.removed));
	} finally {
		env.restore();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('isolationProbe handles isolated realm and refused frames', async () => {
	const { mod, dir } = await loadModules();
	const env1 = installProbeEnv({
		crossOriginIsolated: true,
		onWorker(worker) {
			assert.equal(worker.url, `/stomp/xyz/${mod.ISOLATION_PROBE}/c`);
			worker.onmessage?.({ data: false });
		},
		onFrame(frame, dispatchMessage) {
			if (frame.src.startsWith('data:text/html,')) {
				const child = {
					location: {
						set href(_v) {
							queueMicrotask(() =>
								dispatchMessage(frame.contentWindow, {
									[mod.ISOLATION_PROBE]: 2,
								}),
							);
						},
					},
					get document() {
						throw new Error('SecurityError');
					},
				};
				frame.contentWindow.frames = [child];
				dispatchMessage(frame.contentWindow, {
					[mod.ISOLATION_PROBE]: 1,
				});
				return;
			}
			if (frame.src.endsWith('/p')) {
				frame.contentDocument = { title: mod.ISOLATION_PROBE };
				frame.contentWindow.crossOriginIsolated = true;
				frame.dispatchLoad();
				return;
			}
			frame.contentDocument = { title: mod.ISOLATION_PROBE };
			frame.contentWindow.crossOriginIsolated = false;
			frame.dispatchLoad();
		},
	});
	try {
		const result = await mod.probeIsolation('/stomp/xyz/');
		assert.deepEqual(result, {
			credentialless: false,
			permission: false,
			dip: false,
			blank: false,
		});
	} finally {
		env1.restore();
	}

	const env2 = installProbeEnv({
		crossOriginIsolated: false,
		onFrame(frame, dispatchMessage) {
			if (frame.src.startsWith('data:text/html,')) {
				const child = {
					location: {
						set href(_v) {
							queueMicrotask(() =>
								dispatchMessage(frame.contentWindow, {
									[mod.ISOLATION_PROBE]: 2,
								}),
							);
						},
					},
					document: {},
				};
				frame.contentWindow.frames = [child];
				dispatchMessage(frame.contentWindow, {
					[mod.ISOLATION_PROBE]: 1,
				});
				return;
			}
			frame.contentDocument = { title: 'error' };
			frame.dispatchLoad();
		},
	});
	try {
		const refused = await mod.probeIsolation('/stomp/xyz/');
		assert.equal(refused, null);
	} finally {
		env2.restore();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('controller history helpers dispatch hard reloads and check framePath/stopWindow', async () => {
	const { mod, dir } = await loadModules();
	try {
		const calls = [];
		mod.tellHardReloads(async (url) => {
			calls.push(`tell:${url}`);
		});
		const win = {
			location: {
				href: 'https://host.example/stomp/id/html/a',
				reload() {
					calls.push('reload');
				},
			},
		};
		await mod.reloadWindow(win, false);
		assert.deepEqual(calls, ['reload']);

		await mod.reloadWindow(win, true);
		assert.deepEqual(calls, [
			'reload',
			'tell:https://host.example/stomp/id/html/a',
			'reload',
		]);

		await mod.tellHardReload('https://host.example/stomp/id/html/b');
		assert.equal(calls[3], 'tell:https://host.example/stomp/id/html/b');

		assert.equal(mod.stopWindow(null), false);
		assert.deepEqual(mod.framePath(win, win), []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
