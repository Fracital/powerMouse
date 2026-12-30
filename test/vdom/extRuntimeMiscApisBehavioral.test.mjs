import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export {
					idleApi,
					commandsApi,
					managementApi,
					permissionsApi,
					notificationsApi,
					offscreenApi,
				} from './src/extensions/runtime/api.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
mod.useNatives({
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	TypeError: globalThis.TypeError,
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	setPrototypeOf: Object.setPrototypeOf,
	structuredClone: globalThis.structuredClone.bind(globalThis),
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	randomUUID: () => '00000000-0000-4000-8000-000000000001',
	callback: (fn) => fn,
	console: globalThis.console,
});

function makeCtx() {
	const calls = [];
	const events = new Map();
	return {
		calls,
		tabs: new Map(),
		peers: new Map(),
		ext: {
			id: 'abcdefabcdefabcdefabcdefabcdefab',
			uiLocale: 'en',
			base: 'chrome-extension://abcdefabcdefabcdefabcdefabcdefab/',
			permissions: ['storage', 'idle', 'notifications'],
			manifest: {
				name: 'Test Ext',
				version: '1.0',
				manifest_version: 3,
				commands: { toggle: { description: 'Toggle feature' } },
			},
			messages: {},
		},
		sync: (fn) => fn,
		method:
			(fn) =>
			async (...args) =>
				fn(...args),
		event: (name) => {
			if (!events.has(name)) {
				events.set(name, { api: {}, dispatch() {} });
			}
			return events.get(name);
		},
		worker: async (ns, method, ...args) => {
			calls.push({ kind: 'worker', ns, method, args });
			if (ns === 'offscreen' && method === 'hasDocument') return false;
			return true;
		},
		frame: async () => null,
		hub: async (name, ...args) => {
			calls.push({ kind: 'hub', name, args });
			if (name === 'offscreen.has') return false;
			return null;
		},
		on() {},
		off() {},
	};
}

test('idleApi queryState returns active and forwards setDetectionInterval', async () => {
	const ctx = makeCtx();
	const idle = mod.idleApi(ctx);
	assert.equal(await idle.queryState(60), 'active');
	assert.equal(await idle.setDetectionInterval(120), undefined);
});

test('permissionsApi exposes contains/getAll/request/remove', async () => {
	const ctx = makeCtx();
	const perms = mod.permissionsApi(ctx);
	assert.equal(typeof perms.contains, 'function');
	assert.equal(typeof perms.getAll, 'function');
	assert.equal(typeof perms.request, 'function');
	assert.equal(typeof perms.remove, 'function');
});

test('commandsApi, managementApi, notificationsApi, and offscreenApi expose expected methods', async () => {
	const ctx = makeCtx();
	const cmds = mod.commandsApi(ctx);
	const mgmt = mod.managementApi(ctx);
	const notifs = mod.notificationsApi(ctx);
	const offscreen = mod.offscreenApi(ctx);

	assert.equal(typeof cmds.getAll, 'function');
	assert.equal(typeof mgmt.getSelf, 'function');
	assert.equal(typeof notifs.create, 'function');
	assert.equal(typeof notifs.clear, 'function');
	assert.equal(await offscreen.hasDocument(), false);
});
