import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let platformMod;
let windowProxyMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-w20-twitch-discord-'));
	const platformOut = join(tempDir, 'platform.mjs');
	const windowProxyOut = join(tempDir, 'windowProxy.mjs');

	await Promise.all([
		esbuild.build({
			entryPoints: [resolve('src/vdom/WorkerPlatformApis.ts')],
			outfile: platformOut,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		}),
		esbuild.build({
			entryPoints: [resolve('src/vdom/WindowProxy.ts')],
			outfile: windowProxyOut,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		}),
	]);

	platformMod = await import(pathToFileURL(platformOut).href);
	windowProxyMod = await import(pathToFileURL(windowProxyOut).href);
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

describe('w20 Discord classic https worker importScripts pre-fetch', () => {
	test('discoverClassicWorkerImportScripts extracts direct literal importScripts URLs', () => {
		const urls = platformMod.discoverClassicWorkerImportScripts(
			`importScripts('/assets/a.js', "./b.js", "https://cdn.example/c.js", "data:text/javascript,1", "blob:https://discord.com/x");`,
			'https://discord.com/assets/worker.js',
		);
		assert.deepEqual(urls, [
			'https://discord.com/assets/a.js',
			'https://discord.com/assets/b.js',
			'https://cdn.example/c.js',
		]);
	});

	test('discoverClassicWorkerImportScripts extracts webpack 5 classic worker chunk maps (Discord pattern)', () => {
		const source = `
			(()=>{"use strict";
				var i={};
				i.u=e=>""+({276171:"d6f391d398ea9189",3965:"05d94152e46e25c7",470004:"7009b7d36e460a7b",854890:"ac12d412391fb103",95625:"5531c1f753a7b641"})[e]+".js";
				i.p="/assets/";
				i.f.i=(e,r)=>{t[e]||importScripts(i.p+i.u(e))};
			})();
		`;
		const urls = platformMod.discoverClassicWorkerImportScripts(
			source,
			'https://discord.com/assets/651d62cf0e7c11e6.js',
		);
		assert.deepEqual(urls, [
			'https://discord.com/assets/d6f391d398ea9189.js',
			'https://discord.com/assets/05d94152e46e25c7.js',
			'https://discord.com/assets/7009b7d36e460a7b.js',
			'https://discord.com/assets/ac12d412391fb103.js',
			'https://discord.com/assets/5531c1f753a7b641.js',
		]);
	});

	test('discoverClassicWorkerImportScripts returns empty when no importScripts present and caps at 16', () => {
		assert.deepEqual(
			platformMod.discoverClassicWorkerImportScripts(
				`const x = 1;`,
				'https://discord.com/assets/worker.js',
			),
			[],
		);
		const manyArgs = Array.from({ length: 24 }, (_, i) => `'./c${i}.js'`).join(
			',',
		);
		const capped = platformMod.discoverClassicWorkerImportScripts(
			`importScripts(${manyArgs});`,
			'https://discord.com/assets/worker.js',
		);
		assert.equal(capped.length, 16);
	});

	test('discoverClassicWorkerImportScripts defaults webpack publicPath to ./ when omitted', () => {
		const source = `
			r.u=e=>({1:"one",2:"two"})[e]+".js";
			importScripts(r.u(1));
		`;
		const urls = platformMod.discoverClassicWorkerImportScripts(
			source,
			'https://discord.com/assets/sub/entry.js',
		);
		assert.deepEqual(urls, [
			'https://discord.com/assets/sub/one.js',
			'https://discord.com/assets/sub/two.js',
		]);
	});

	test('ScopedWorker pre-fetches Discord-style webpack chunk maps with async-only scriptLoader', async () => {
		const files = {
			'https://discord.com/assets/651d62cf0e7c11e6.js': `
				self.webpackChunkdiscord_app = [];
				const mods = {};
				self.webpackChunkdiscord_app.push = function(entry) {
					Object.assign(mods, entry[1]);
				};
				const i = {};
				i.u = e => "" + ({854890:"ac12d412391fb103",95625:"5531c1f753a7b641"})[e] + ".js";
				i.p = "/assets/";
				importScripts(i.p + i.u(854890));
				const out = {};
				mods[854890](out);
				self.postMessage({ ok: true, value: out.answer });
			`,
			'https://discord.com/assets/ac12d412391fb103.js': `
				self.webpackChunkdiscord_app.push([[854890], {
					854890: function(mod) { mod.answer = 42; }
				}]);
			`,
			// 5531c1f753a7b641.js intentionally missing to verify best-effort prefetch
		};

		const fetched = [];
		const target = {};
		const handle = platformMod.installWorkerPlatformApis(target, {
			url: 'https://discord.com/login',
			origin: 'https://discord.com',
			scriptLoader: async (url) => {
				fetched.push(url);
				if (!(url in files)) throw new Error(`HTTP 404 ${url}`);
				return files[url];
			},
		});
		const worker = new target.Worker(
			'https://discord.com/assets/651d62cf0e7c11e6.js',
		);
		try {
			const msg = await waitForMessage(worker);
			assert.deepEqual(msg, { ok: true, value: 42 });
			assert.ok(
				fetched.includes('https://discord.com/assets/ac12d412391fb103.js'),
			);
		} finally {
			worker.terminate();
			handle.dispose();
		}
	});

	test('ScopedWorker still throws NetworkError for un-discovered importScripts URLs', async () => {
		const target = {};
		const handle = platformMod.installWorkerPlatformApis(target, {
			url: 'https://discord.com/login',
			origin: 'https://discord.com',
			scriptLoader: async () => `
				try {
					const dyn = '/assets/dynamic-' + 'missing.js';
					importScripts(dyn);
					self.postMessage({ threw: false });
				} catch (e) {
					self.postMessage({ threw: true, name: e.name, message: String(e.message || '') });
				}
			`,
		});
		const worker = new target.Worker(
			'https://discord.com/assets/dynamic-worker.js',
		);
		try {
			const msg = await waitForMessage(worker);
			assert.equal(msg.threw, true);
			assert.equal(msg.name, 'NetworkError');
			assert.match(msg.message, /importScripts/);
		} finally {
			worker.terminate();
			handle.dispose();
		}
	});
});

describe('w20 Twitch cross-origin WindowProxy SecurityError contract', () => {
	test('createRestrictedWindowProxy throws DOMException SecurityError (code 18) for forbidden reads', () => {
		const proxy = windowProxyMod.createRestrictedWindowProxy({
			getCallerOrigin: () => 'https://k.twitchcdn.net',
			getTargetOrigin: () => 'https://www.twitch.tv',
			isSameOrigin: () => false,
			navigateFn: () => {},
		});
		assert.throws(
			() => proxy.document,
			(err) => {
				assert.equal(err.name, 'SecurityError');
				assert.equal(err.code, 18);
				assert.equal(
					err.message,
					'Blocked a frame with origin "https://k.twitchcdn.net" from accessing a cross-origin frame.',
				);
				return true;
			},
		);
		// Cross-origin-allowed properties still succeed.
		assert.equal(proxy.closed, false);
		assert.equal(proxy.length, 0);
	});
});
