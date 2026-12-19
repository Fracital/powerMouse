import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let workersMod;
let platformMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-w18-discord-worker-'));
	const workersOut = join(tempDir, 'workers.mjs');
	const platformOut = join(tempDir, 'platform.mjs');

	await Promise.all([
		esbuild.build({
			entryPoints: [resolve('src/realm/mdnIndexedDbAndWorkers.ts')],
			outfile: workersOut,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		}),
		esbuild.build({
			entryPoints: [resolve('src/vdom/WorkerPlatformApis.ts')],
			outfile: platformOut,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		}),
	]);

	workersMod = await import(pathToFileURL(workersOut).href);
	platformMod = await import(pathToFileURL(platformOut).href);
});

after(() => {
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

function waitForMessage(worker, timeoutMs = 3000) {
	return new Promise((resolveMsg, rejectMsg) => {
		const timer = setTimeout(
			() => rejectMsg(new Error('Timed out waiting for worker message')),
			timeoutMs,
		);
		worker.addEventListener('message', (ev) => {
			clearTimeout(timer);
			resolveMsg(ev.data);
		});
		worker.addEventListener('error', (ev) => {
			clearTimeout(timer);
			rejectMsg(ev.error || new Error(ev.message || 'Worker error'));
		});
	});
}

describe('w18 Discord VirtualWorker importScripts support', () => {
	test('exposes self.importScripts and treats zero-arg call as a no-op', async () => {
		const worker = new workersMod.VirtualWorker(
			'https://discord.com/assets/worker.js',
			{
				origin: 'https://discord.com',
				scriptSource: `
					importScripts();
					self.postMessage({ type: typeof self.importScripts });
				`,
			},
		);
		try {
			const msg = await waitForMessage(worker);
			assert.deepEqual(msg, { type: 'function' });
		} finally {
			worker.terminate();
		}
	});

	test('resolves relative URLs and executes webpack-style chunks via syncScriptLoader', async () => {
		const requested = [];
		const chunks = {
			'https://discord.com/assets/chunkA.js': `
				(self.webpackChunkdiscord_app = self.webpackChunkdiscord_app || []).push([[1], {
					344390: function(mod) { mod.HM = function(n) { return n * 2; }; }
				}]);
			`,
			'https://discord.com/assets/chunkB.js': `
				self.__order = (self.__order || []).concat('B');
			`,
		};

		const worker = new workersMod.VirtualWorker(
			'https://discord.com/assets/651d62cf0e7c11e6.js',
			{
				origin: 'https://discord.com',
				syncScriptLoader(url) {
					requested.push(url);
					if (!(url in chunks)) throw new Error('404');
					return chunks[url];
				},
				scriptSource: `
					self.webpackChunkdiscord_app = [];
					const mods = {};
					self.webpackChunkdiscord_app.push = function(entry) {
						Object.assign(mods, entry[1]);
					};
					self.__order = [];
					importScripts('/assets/chunkA.js', './chunkB.js');
					const o = {};
					mods[344390](o);
					self.postMessage({ doubled: o.HM(21), order: self.__order });
				`,
			},
		);
		try {
			const msg = await waitForMessage(worker);
			assert.deepEqual(msg, { doubled: 42, order: ['B'] });
			assert.deepEqual(requested, [
				'https://discord.com/assets/chunkA.js',
				'https://discord.com/assets/chunkB.js',
			]);
		} finally {
			worker.terminate();
		}
	});

	test('falls back to synchronous scriptLoader return value', async () => {
		const worker = new workersMod.VirtualWorker(
			'https://discord.com/assets/entry.js',
			{
				origin: 'https://discord.com',
				scriptLoader(url) {
					if (url.endsWith('/helper.js')) return 'self.__val = 99;';
					throw new Error(`unexpected ${url}`);
				},
				scriptSource: `
					importScripts('/assets/helper.js');
					self.postMessage({ val: self.__val });
				`,
			},
		);
		try {
			const msg = await waitForMessage(worker);
			assert.deepEqual(msg, { val: 99 });
		} finally {
			worker.terminate();
		}
	});

	test('throws NetworkError instead of TypeError when only async scriptLoader is configured', async () => {
		const worker = new workersMod.VirtualWorker(
			'https://discord.com/assets/async-only.js',
			{
				origin: 'https://discord.com',
				scriptLoader: async () => 'self.__nope = true;',
				scriptSource: `
					try {
						importScripts('/assets/missing.js');
						self.postMessage({ threw: false });
					} catch (e) {
						self.postMessage({ threw: true, name: e.name, message: String(e.message || '') });
					}
				`,
			},
		);
		try {
			const msg = await waitForMessage(worker);
			assert.equal(msg.threw, true);
			assert.equal(msg.name, 'NetworkError');
			assert.match(msg.message, /importScripts/);
		} finally {
			worker.terminate();
		}
	});

	test('installWorkerPlatformApis forwards syncScriptLoader to ScopedWorker', async () => {
		const target = {};
		const handle = platformMod.installWorkerPlatformApis(target, {
			url: 'https://discord.com/login',
			origin: 'https://discord.com',
			syncScriptLoader(url) {
				if (url === 'https://discord.com/assets/dep.js') {
					return 'self.__depLoaded = true;';
				}
				throw new Error(`missing ${url}`);
			},
		});
		const worker = new target.Worker('https://discord.com/assets/main.js', {
			scriptSource: `
				importScripts('/assets/dep.js');
				self.postMessage({ depLoaded: Boolean(self.__depLoaded) });
			`,
		});
		try {
			const msg = await waitForMessage(worker);
			assert.deepEqual(msg, { depLoaded: true });
		} finally {
			worker.terminate();
			handle.dispose();
		}
	});
});
