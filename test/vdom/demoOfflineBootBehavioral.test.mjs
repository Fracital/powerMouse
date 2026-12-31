import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import esbuild from 'esbuild';

async function loadOfflineBoot({
	adblock = true,
	commits = null,
	vibeos = false,
} = {}) {
	const result = await esbuild.build({
		entryPoints: [path.resolve('demo/offline/boot.mjs')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		define: {
			__PM_PRELUDE__: '""',
			__PM_ADBLOCK__: JSON.stringify(adblock),
			__PM_BUILD__: JSON.stringify({ version: '1.2.3-test' }),
			__PM_COMMITS__: JSON.stringify(commits),
			__PM_VIBEOS__: JSON.stringify(vibeos),
		},
		plugins: [
			{
				name: 'stub-offline-boot-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\/host\.mjs$/ }, () => ({
						path: 'stub:host',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/vibeos\.mjs$/ }, () => ({
						path: 'stub:vibeos',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'stub:host') {
							return {
								contents: `
									export const ORIGIN = 'https://offline.invalid';
									export const dialing = true;
									export const torOptions = { sharedWorker: false };
									export function createFrame() { return null; }
									export async function install(opts) {
										globalThis.__capturedInstall = opts;
										opts.decodedMap = await opts.decoded;
										return { installed: true, scope: opts.scope, profile: opts.profile };
									}
								`,
								loader: 'js',
							};
						}
						return {
							contents: 'export const vibeosFiles = { ok: true };',
							loader: 'js',
						};
					});
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('demo/offline/boot.mjs configures STOMP_CONFIG, decodes gzip/plain payload into tor scope, serves answers, and saves wisp', async (t) => {
	const rawBytes = Buffer.from('plain-body', 'utf8').toString('base64');
	const gzBytes = gzipSync(Buffer.from('gzip-body', 'utf8')).toString('base64');
	const payload = {
		'/stomp/plain.txt': ['text/plain', 'identity', rawBytes],
		'/stomp/app.js': ['text/javascript', 'gzip', gzBytes],
	};

	const storage = new Map();
	let replacedState = null;
	let replacedUrl = null;
	let reloaded = 0;

	const prevGlobals = {
		location: globalThis.location,
		history: globalThis.history,
		localStorage: globalThis.localStorage,
		document: globalThis.document,
		PMProfile: globalThis.PMProfile,
		STOMP_CONFIG: globalThis.STOMP_CONFIG,
		STOMP_OFFLINE: globalThis.STOMP_OFFLINE,
		__capturedInstall: globalThis.__capturedInstall,
	};

	globalThis.location = {
		href: 'https://offline.invalid/index.html?wisp=wss://query.wisp/path',
		search: '?wisp=wss://query.wisp/path',
		reload() {
			reloaded++;
		},
	};
	globalThis.history = {
		state: {},
		replaceState(state, _title, url) {
			replacedState = state;
			replacedUrl = String(url);
			this.state = state;
		},
	};
	globalThis.localStorage = {
		getItem: (k) => storage.get(k) ?? null,
		setItem: (k, v) => storage.set(k, String(v)),
		removeItem: (k) => storage.delete(k),
	};
	globalThis.document = {
		getElementById(id) {
			if (id === 'pm-wisp') {
				return { textContent: JSON.stringify('wss://builtin.wisp/') };
			}
			if (id === 'pm-files') {
				return { textContent: JSON.stringify(payload) };
			}
			return null;
		},
	};
	globalThis.PMProfile = { tor: true, id: 'tor' };

	const prevFromBase64 = Uint8Array.fromBase64;
	if (typeof Uint8Array.fromBase64 !== 'function') {
		Uint8Array.fromBase64 = (b64) => new Uint8Array(Buffer.from(b64, 'base64'));
	}

	t.after(() => {
		if (prevFromBase64 === undefined) delete Uint8Array.fromBase64;
		else Uint8Array.fromBase64 = prevFromBase64;
		for (const [key, val] of Object.entries(prevGlobals)) {
			if (val === undefined) delete globalThis[key];
			else globalThis[key] = val;
		}
	});

	await loadOfflineBoot({ adblock: false, commits: null, vibeos: true });
	const installed = await globalThis.STOMP_OFFLINE.ready;
	assert.deepEqual(installed, {
		installed: true,
		scope: '/stomp-tor/',
		profile: 'tor',
	});

	// Query param wisp overrides built-in; wss:// enables webTransport.
	assert.equal(globalThis.STOMP_CONFIG.wisp, 'wss://query.wisp/path');
	assert.deepEqual(globalThis.STOMP_CONFIG.webTransport, {
		url: 'https://query.wisp/path',
	});
	assert.equal(globalThis.STOMP_CONFIG.adblock, false);
	assert.deepEqual(globalThis.STOMP_OFFLINE.vibeos, { ok: true });

	// Payload files mapped under /stomp-tor/ and gunzipped when coded gzip.
	const { decodedMap, answers } = globalThis.__capturedInstall;
	assert.equal(
		await decodedMap.get('/stomp-tor/plain.txt').text(),
		'plain-body',
	);
	assert.equal(await decodedMap.get('/stomp-tor/app.js').text(), 'gzip-body');

	// /api/status returns version; /api/commits returns 502 without git commits.
	const statusRes = answers.get('/api/status')();
	assert.equal(statusRes.status, 200);
	assert.equal((await statusRes.json()).version, '1.2.3-test');

	const commitsRes = answers.get('/api/commits')();
	assert.equal(commitsRes.status, 502);

	// wisp.save removes ?wisp=, updates history.state + localStorage, and reloads.
	globalThis.STOMP_OFFLINE.wisp.save('wss://saved.wisp/');
	assert.equal(replacedState['stomp-demo:wisp'], 'wss://saved.wisp/');
	assert.equal(storage.get('stomp-demo:wisp'), 'wss://saved.wisp/');
	assert.equal(replacedUrl.includes('wisp='), false);
	assert.equal(reloaded, 1);

	globalThis.STOMP_OFFLINE.wisp.save('');
	assert.equal(storage.has('stomp-demo:wisp'), false);
	assert.equal(reloaded, 2);
});
