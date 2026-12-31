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
		`stomp-devtools-ext-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outBridge = join(outDir, 'CDPBridge.mjs');
	const outExt = join(outDir, 'extensions.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/devtools/CDPBridge.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outBridge,
		}),
		esbuild.build({
			entryPoints: ['src/devtools/domains/extensions.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outExt,
		}),
	]);
	const [bridgeMod, extMod] = await Promise.all([
		import(pathToFileURL(outBridge).href),
		import(pathToFileURL(outExt).href),
	]);
	return {
		CDPBridge: bridgeMod.CDPBridge,
		registerExtensionsDomain: extMod.registerExtensionsDomain,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('devtools Extensions domain behavioral over CDPBridge', async () => {
	const { CDPBridge, registerExtensionsDomain, cleanup } = await loadModules();
	try {
		const bridge = new CDPBridge();
		const events = [];
		bridge.onEvent((ev) => events.push(ev));

		const ext = {
			id: 'ext-1',
			name: 'Demo Extension',
			version: '1.0.0',
			enabled: true,
			permissions: ['storage'],
			hostPermissions: ['https://*.example.com/*'],
		};
		const logs = [
			{
				extensionId: 'ext-1',
				level: 'info',
				source: 'background',
				message: 'started',
				timestamp: 1000,
			},
		];
		const adapter = {
			list: () => [ext],
			get: (id) => (id === ext.id ? ext : undefined),
			setEnabled: (id, enabled) => {
				if (id === ext.id) ext.enabled = enabled;
				return true;
			},
			getPermissions: () => ({
				permissions: ext.permissions,
				hostPermissions: ext.hostPermissions,
			}),
			reload: () => ({ reloaded: true, version: '1.0.1' }),
			evaluateInRealm: (_id, expr) => ({ expr, ok: true }),
			openPopup: (id) => ({
				extensionId: id,
				opened: true,
				popupUrl: 'chrome-extension://ext-1/popup.html',
				width: 320,
				height: 480,
			}),
			getBackgroundLogs: () => logs,
		};

		const reg = registerExtensionsDomain(bridge, adapter);
		const send = async (id, method, params) => {
			return await bridge.handleRawMessage(
				JSON.stringify({ id, method, params }),
			);
		};

		const listRes = await send(1, 'Extensions.listExtensions');
		assert.equal(listRes.result.extensions.length, 1);
		assert.equal(listRes.result.extensions[0].id, 'ext-1');

		const toggleRes = await send(2, 'Extensions.setEnabled', {
			extensionId: 'ext-1',
			enabled: false,
		});
		assert.equal(toggleRes.error, undefined);
		assert.equal(ext.enabled, false);

		const permsRes = await send(3, 'Extensions.getPermissions', {
			extensionId: 'ext-1',
		});
		assert.deepEqual(permsRes.result.permissions, ['storage']);

		const reloadRes = await send(4, 'Extensions.reloadExtension', {
			extensionId: 'ext-1',
		});
		assert.equal(reloadRes.result.reloaded, true);

		const evalRes = await send(5, 'Extensions.evaluateInExtensionRealm', {
			extensionId: 'ext-1',
			expression: '1 + 1',
			returnByValue: true,
		});
		assert.deepEqual(evalRes.result.result.value, { expr: '1 + 1', ok: true });

		const popupRes = await send(6, 'Extensions.openPopup', {
			extensionId: 'ext-1',
		});
		assert.equal(popupRes.result.opened, true);

		const logsRes = await send(7, 'Extensions.getBackgroundLogs', {
			extensionId: 'ext-1',
		});
		assert.equal(logsRes.result.logs.length, 1);
		assert.equal(logsRes.result.logs[0].message, 'started');

		// Missing extension returns CDP error
		const missRes = await send(8, 'Extensions.setEnabled', {
			extensionId: 'does-not-exist',
			enabled: true,
		});
		assert.ok(missRes.error);

		// notifyEvent emits Extensions.backgroundLogAdded once enabled
		await send(9, 'Extensions.enable');
		reg.notifyEvent({
			type: 'backgroundLog',
			entry: {
				extensionId: 'ext-1',
				level: 'warn',
				source: 'background',
				message: 'warned',
				timestamp: 2000,
			},
		});
		assert.ok(events.some((e) => e.method === 'Extensions.backgroundLogAdded'));

		reg.dispose();
	} finally {
		cleanup();
	}
});
