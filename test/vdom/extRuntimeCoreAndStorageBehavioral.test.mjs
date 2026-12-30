import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApis() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { runtimeApi, storageApi } from './src/extensions/runtime/api.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

function makeCtx() {
	const extId = 'a'.repeat(32);
	const manifest = { manifest_version: 3, name: 'CoreExt', version: '1.0.0' };
	const workerCalls = [];
	const onMap = new Map();
	const dispatched = [];
	return {
		ext: { id: extId, manifest },
		kind: 'content',
		workerCalls,
		onMap,
		dispatched,
		method: (fn) => fn,
		sync: (fn) => fn,
		on: (type, fn) => onMap.set(type, fn),
		event: (name) => ({
			api: { name },
			dispatch: (args) => dispatched.push([name, args]),
		}),
		worker: async (ns, op, ...args) => {
			workerCalls.push([ns, op, ...args]);
			return { ok: true };
		},
	};
}

test('runtimeApi exposes id, getURL, cloned manifest, enums, and refuses cross-extension messaging', async () => {
	const { runtimeApi, useNatives } = await loadApis();
	useNatives({ Promise, JSON, defineProperty: Object.defineProperty });
	const ctx = makeCtx();
	const rt = runtimeApi(ctx);

	assert.equal(rt.id, ctx.ext.id);
	assert.equal(
		rt.getURL('/icons/../app.js'),
		`chrome-extension://${ctx.ext.id}/app.js`,
	);

	const m = rt.getManifest();
	assert.deepEqual(m, ctx.ext.manifest);
	m.name = 'Mutated';
	assert.equal(ctx.ext.manifest.name, 'CoreExt');

	assert.equal(rt.OnInstalledReason.INSTALL, 'install');
	assert.equal(rt.PlatformOs.LINUX, 'linux');
	assert.throws(
		() => rt.sendMessage('b'.repeat(32), { hi: 1 }),
		/another extension/,
	);
});

test('storageApi exposes area quotas, delegates worker ops, and fans out storage change events', async () => {
	const { storageApi, useNatives } = await loadApis();
	useNatives({ Promise, JSON, defineProperty: Object.defineProperty });
	const ctx = makeCtx();
	const storage = storageApi(ctx);

	assert.equal(storage.local.QUOTA_BYTES, 10_485_760);
	assert.equal(storage.sync.MAX_ITEMS, 512);
	assert.equal(storage.session.QUOTA_BYTES, 10_485_760);
	assert.equal(storage.AccessLevel.TRUSTED_CONTEXTS, 'TRUSTED_CONTEXTS');

	await storage.local.get('k');
	await storage.sync.set({ a: 1 });
	await storage.local.remove('k');
	await storage.session.clear();
	assert.deepEqual(ctx.workerCalls, [
		['storage', 'get', 'local', 'k'],
		['storage', 'set', 'sync', { a: 1 }],
		['storage', 'remove', 'local', 'k'],
		['storage', 'clear', 'session'],
	]);

	ctx.onMap.get('storage')({
		area: 'local',
		changes: { a: { oldValue: 1, newValue: 2 } },
	});
	assert.deepEqual(ctx.dispatched, [
		['storage.onChanged', [{ a: { oldValue: 1, newValue: 2 } }, 'local']],
		['storage.local.onChanged', [{ a: { oldValue: 1, newValue: 2 } }]],
	]);
});
