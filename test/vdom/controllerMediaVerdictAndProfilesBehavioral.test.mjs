import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-ctrl-media-profiles-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const entry = join(outDir, 'entry.ts');
	const outFile = join(outDir, 'bundle.mjs');
	writeFileSync(
		entry,
		[
			`export { mediaVerdict } from ${JSON.stringify(join(process.cwd(), 'src/controller/mediaVerdict.ts'))};`,
			`export { profileWorker, serviceWorkerScript, forgetProfile } from ${JSON.stringify(join(process.cwd(), 'src/controller/profiles.ts'))};`,
		].join('\n'),
	);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('mediaVerdict guards missing featurePolicy, returns error details, and stops unexpected tracks', async () => {
	const { mod, cleanup } = await loadModules();
	const prevDoc = globalThis.document;
	try {
		const { mediaVerdict } = mod;
		let frameConfig = null;

		globalThis.document = {
			documentElement: {
				appendChild: () => {},
			},
			createElement: () => ({
				hidden: false,
				setAttribute: () => {},
				remove: () => {},
				get contentDocument() {
					return frameConfig.doc;
				},
				get contentWindow() {
					return frameConfig.win;
				},
			}),
		};

		// Firefox-like frame without featurePolicy returns null immediately
		frameConfig = { doc: {}, win: null };
		assert.equal(await mediaVerdict({ video: true }), null);

		// Rejection preserves name, message, and optional constraint
		frameConfig = {
			doc: { featurePolicy: {} },
			win: {
				navigator: {
					mediaDevices: {
						getUserMedia: async () => {
							const err = new Error('bad constraint');
							err.name = 'OverconstrainedError';
							err.constraint = 'width';
							throw err;
						},
					},
				},
			},
		};
		assert.deepEqual(
			await mediaVerdict({ video: { width: { exact: 99999 } } }),
			{
				name: 'OverconstrainedError',
				message: 'bad constraint',
				constraint: 'width',
			},
		);

		// Unexpected stream resolution returns null and stops its tracks
		let stopped = false;
		frameConfig = {
			doc: { featurePolicy: {} },
			win: {
				navigator: {
					mediaDevices: {
						getUserMedia: async () => ({
							getTracks: () => [{ stop: () => (stopped = true) }],
						}),
					},
				},
			},
		};
		assert.equal(await mediaVerdict({ audio: true }), null);
		assert.equal(stopped, true);
	} finally {
		globalThis.document = prevDoc;
		cleanup();
	}
});

test('profileWorker, serviceWorkerScript, and forgetProfile enforce default-profile and naming rules', async () => {
	const { mod, cleanup } = await loadModules();
	const prevStorage = globalThis.localStorage;
	const store = new Map();
	globalThis.localStorage = {
		getItem: (k) => store.get(k) ?? null,
		setItem: (k, v) => store.set(k, v),
		removeItem: (k) => store.delete(k),
		key: (i) => [...store.keys()][i] ?? null,
		get length() {
			return store.size;
		},
	};
	try {
		const { profileWorker, serviceWorkerScript, forgetProfile } = mod;

		assert.equal(profileWorker(''), '');

		const q1 = profileWorker('tor');
		const q2 = profileWorker('tor');
		assert.ok(q1.startsWith('?profile=tor&worker='));
		assert.equal(q1, q2);

		const swUrl = serviceWorkerScript(
			'https://proxy.local/stomp/',
			undefined,
			'tor',
		);
		assert.equal(swUrl.searchParams.get('profile'), 'tor');
		assert.ok(swUrl.searchParams.get('worker'));

		await assert.rejects(() => forgetProfile(''), TypeError);
	} finally {
		globalThis.localStorage = prevStorage;
		cleanup();
	}
});
