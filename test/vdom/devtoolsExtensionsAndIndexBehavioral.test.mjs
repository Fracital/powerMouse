import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}devtools-ext-index-entry.mjs`;
const bundle = `${outDir}devtools-ext-index.mjs`;

writeFileSync(
	entry,
	`export { createStompCDPBridge } from ${JSON.stringify(`${root}src/devtools/index.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const { createStompCDPBridge } = await import(pathToFileURL(bundle).href);

test('createStompCDPBridge wires Extensions domain lifecycle, eval, popup, and log limits', async () => {
	const state = [
		{
			id: 'ext1',
			name: 'Demo',
			version: '1.2.3',
			enabled: true,
			permissions: ['storage'],
			hostPermissions: ['https://example.com/*'],
		},
	];
	const events = [];
	const bundleBridge = createStompCDPBridge({
		extensions: {
			list: () => state,
			setEnabled: (id, enabled) => {
				const found = state.find((e) => e.id === id);
				if (found) found.enabled = enabled;
			},
			reload: () => ({ reloaded: true, version: '1.2.4' }),
			evaluateInRealm: (_id, expr, opts) => {
				if (expr === 'boom') throw new Error('eval failed');
				if (expr === 'async' && opts?.awaitPromise) return Promise.resolve(42);
				if (expr === 'bigint') return 7n;
				return { ok: true, expr };
			},
			openPopup: (id) => ({
				extensionId: id,
				opened: true,
				popupUrl: 'popup.html',
			}),
		},
	});
	bundleBridge.bridge.onEvent((ev) => events.push(ev));

	await bundleBridge.bridge.dispatch({ id: 1, method: 'Extensions.enable' });

	const listed = await bundleBridge.bridge.dispatch({
		id: 2,
		method: 'Extensions.listExtensions',
	});
	assert.equal(listed.result.extensions.length, 1);
	assert.equal(listed.result.extensions[0].name, 'Demo');

	const toggled = await bundleBridge.bridge.dispatch({
		id: 3,
		method: 'Extensions.setEnabled',
		params: { extensionId: 'ext1', enabled: false },
	});
	assert.equal(toggled.result.enabled, false);
	assert.equal(
		events.some((e) => e.method === 'Extensions.extensionUpdated'),
		true,
	);

	const perms = await bundleBridge.bridge.dispatch({
		id: 4,
		method: 'Extensions.getPermissions',
		params: { extensionId: 'ext1' },
	});
	assert.deepEqual(perms.result.permissions, ['storage']);

	const reloaded = await bundleBridge.bridge.dispatch({
		id: 5,
		method: 'Extensions.reloadExtension',
		params: { extensionId: 'ext1' },
	});
	assert.equal(reloaded.result.version, '1.2.4');

	const okEval = await bundleBridge.bridge.dispatch({
		id: 6,
		method: 'Extensions.evaluateInExtensionRealm',
		params: { extensionId: 'ext1', expression: 'ok', returnByValue: true },
	});
	assert.deepEqual(okEval.result.result.value, { ok: true, expr: 'ok' });

	const asyncEval = await bundleBridge.bridge.dispatch({
		id: 7,
		method: 'Extensions.evaluateInExtensionRealm',
		params: { extensionId: 'ext1', expression: 'async', awaitPromise: true },
	});
	assert.equal(asyncEval.result.result.value, 42);

	const bigEval = await bundleBridge.bridge.dispatch({
		id: 8,
		method: 'Extensions.evaluateInExtensionRealm',
		params: { extensionId: 'ext1', expression: 'bigint' },
	});
	assert.equal(bigEval.result.result.unserializableValue, '7n');

	const errEval = await bundleBridge.bridge.dispatch({
		id: 9,
		method: 'Extensions.evaluateInExtensionRealm',
		params: { extensionId: 'ext1', expression: 'boom' },
	});
	assert.ok(errEval.result.exceptionDetails.text.includes('eval failed'));

	const popup = await bundleBridge.bridge.dispatch({
		id: 10,
		method: 'Extensions.openPopup',
		params: { extensionId: 'ext1' },
	});
	assert.equal(popup.result.opened, true);

	for (let i = 1; i <= 3; i++) {
		bundleBridge.extensions.notifyEvent({
			type: 'backgroundLog',
			entry: {
				extensionId: 'ext1',
				level: 'info',
				source: 'background',
				message: `msg-${i}`,
				timestamp: i,
			},
		});
	}
	const oneLog = await bundleBridge.bridge.dispatch({
		id: 11,
		method: 'Extensions.getBackgroundLogs',
		params: { extensionId: 'ext1', limit: 1 },
	});
	assert.equal(oneLog.result.logs.length, 1);
	assert.equal(oneLog.result.logs[0].message, 'msg-3');

	const fracLog = await bundleBridge.bridge.dispatch({
		id: 12,
		method: 'Extensions.getBackgroundLogs',
		params: { extensionId: 'ext1', limit: 0.5 },
	});
	assert.equal(fracLog.result.logs.length, 3);

	bundleBridge.dispose();
});
