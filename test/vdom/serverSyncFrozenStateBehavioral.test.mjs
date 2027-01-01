import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSyncFrozen(tag) {
	const result = await esbuild.build({
		stdin: {
			contents: `
				// ${tag}
				export {
					syncFrozen,
					knowSyncFrozen,
					learnSyncFrozen,
					syncSeed,
				} from './src/server/syncFrozen.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text + `\n// ${tag}\n`;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('syncFrozen retries failed probes up to asks limit, persists boolean answer, and returns undefined syncSeed when false', async () => {
	const mod = await loadSyncFrozen('probe');
	assert.equal(mod.syncFrozen(), undefined);

	const saved = [];
	let calls = 0;
	const asker = async () => {
		calls++;
		if (calls === 1) return null;
		if (calls === 2) throw new Error('probe failed');
		return false;
	};

	mod.knowSyncFrozen(undefined, asker, (v) => saved.push(v));
	await mod.learnSyncFrozen();
	assert.equal(mod.syncFrozen(), undefined);

	await mod.learnSyncFrozen();
	assert.equal(mod.syncFrozen(), undefined);

	await mod.learnSyncFrozen();
	assert.equal(mod.syncFrozen(), false);
	assert.deepEqual(saved, [false]);
	assert.equal(calls, 3);

	// Subsequent learnSyncFrozen is a no-op once known
	await mod.learnSyncFrozen();
	assert.equal(calls, 3);

	// syncSeed returns undefined when frozen is false
	assert.equal(
		await mod.syncSeed(
			new URL('https://a.example/'),
			'https://a.example',
			false,
			{ get: async () => [] },
			undefined,
		),
		undefined,
	);
});

test('syncSeed collects cookies and stores with cross-site partition when frozen is true', async () => {
	const mod = await loadSyncFrozen('seed');
	mod.knowSyncFrozen(
		true,
		async () => false,
		() => {},
	);
	assert.equal(mod.syncFrozen(), true);

	let capturedOpts;
	const cookies = {
		get: async (_href, opts) => {
			capturedOpts = opts;
			return [{ name: 'sid', value: 'abc' }];
		},
	};
	const storage = {
		localStorage: { getAll: async (key) => ({ k: `local:${key}` }) },
		sessionStorage: { getAll: async (key) => ({ k: `session:${key}` }) },
	};

	const seed = await mod.syncSeed(
		new URL('https://sub.frame.example/path'),
		'https://top.example',
		false,
		cookies,
		storage,
	);
	assert.equal(seed.key, 'https://sub.frame.example^https://top.example');
	assert.deepEqual(capturedOpts, {
		partitionKey: 'https://top.example',
		site: 'cross-site',
	});
	assert.deepEqual(seed.cookies, [{ name: 'sid', value: 'abc' }]);
	assert.deepEqual(seed.local, {
		k: 'local:https://sub.frame.example^https://top.example',
	});
	assert.deepEqual(seed.session, {
		k: 'session:https://sub.frame.example^https://top.example',
	});
});
