import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					managementApi,
					permissionsApi,
				} from './src/extensions/runtime/api.ts';
				export { ChromeEvent } from './src/extensions/runtime/context.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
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
mod.useNatives({ Promise, Error, TypeError, JSON, setTimeout, Reflect });

function makeCtx() {
	const calls = [];
	const events = new Map();
	return {
		calls,
		ext: { id: 'a'.repeat(32), manifest: {} },
		event(name) {
			let ev = events.get(name);
			if (!ev) events.set(name, (ev = new mod.ChromeEvent(this, name)));
			return ev;
		},
		worker: async (area, call, ...args) => {
			calls.push({ area, call, args });
			return { area, call, args };
		},
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
	};
}

test('permissionsApi forwards worker methods, exposes host access void stubs, and wires events', async () => {
	const ctx = makeCtx();
	const perms = mod.permissionsApi(ctx);
	await perms.contains({ permissions: ['tabs'] });
	assert.deepEqual(ctx.calls[0], {
		area: 'permissions',
		call: 'contains',
		args: [{ permissions: ['tabs'] }],
	});
	assert.equal(await perms.addHostAccessRequest({ tabId: 1 }), undefined);
	assert.equal(await perms.removeHostAccessRequest({ tabId: 1 }), undefined);
	assert.equal(typeof perms.onAdded.addListener, 'function');
	assert.equal(typeof perms.onRemoved.addListener, 'function');
});

test('managementApi forwards calls and treats setEnabled/uninstallSelf as voidResult', async () => {
	const ctx = makeCtx();
	const mgmt = mod.managementApi(ctx);
	const self = await mgmt.getSelf();
	assert.deepEqual(self, { area: 'management', call: 'getSelf', args: [] });
	assert.equal(await mgmt.setEnabled('ext-1', false), undefined);
	assert.equal(await mgmt.uninstallSelf(), undefined);
	assert.equal(typeof mgmt.onInstalled.addListener, 'function');
	assert.equal(typeof mgmt.onDisabled.addListener, 'function');
});
