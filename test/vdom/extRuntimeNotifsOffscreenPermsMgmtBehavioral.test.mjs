import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export {
					notificationsApi,
					offscreenApi,
					permissionsApi,
					managementApi,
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
let seq = 0;
mod.useNatives({
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	Error: globalThis.Error,
	TypeError: globalThis.TypeError,
	Promise: globalThis.Promise,
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	setPrototypeOf: Object.setPrototypeOf,
	structuredClone: globalThis.structuredClone.bind(globalThis),
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	randomUUID: () => `uuid-${++seq}`,
	callback: (fn) => fn,
	console: globalThis.console,
});

function makeCtx() {
	const calls = [];
	const events = new Map();
	return {
		calls,
		ext: {
			id: 'a'.repeat(32),
			name: 'MiscExt',
			manifest: { manifest_version: 3 },
		},
		method:
			(fn, { voidResult = false } = {}) =>
			async (...args) => {
				const value = await fn(...args);
				return voidResult ? undefined : value;
			},
		event: (name) => {
			if (!events.has(name)) events.set(name, { api: { name }, dispatch() {} });
			return events.get(name);
		},
		hub: async (name, ...args) => {
			calls.push({ kind: 'hub', name, args });
			if (name === 'notify.clear') return true;
			if (name === 'notify.all') return { n1: true };
			if (name === 'offscreen.has') return true;
			return undefined;
		},
		worker: async (area, name, ...args) => {
			calls.push({ kind: 'worker', area, name, args });
			if (area === 'permissions' && name === 'contains') return true;
			if (area === 'management' && name === 'getSelf')
				return { id: 'a'.repeat(32) };
			return 'ignored-for-void';
		},
	};
}

test('notificationsApi and offscreenApi forward ids, cloned options, and cleaned paths', async () => {
	const ctx = makeCtx();
	const notifs = mod.notificationsApi(ctx);

	assert.equal(notifs.TemplateType.BASIC, 'basic');
	assert.equal(notifs.PermissionLevel.GRANTED, 'granted');
	assert.equal(await notifs.getPermissionLevel(), 'granted');

	const opts = { type: 'basic', title: 'Hi', nested: { ok: true } };
	assert.equal(await notifs.create('explicit-id', opts), 'explicit-id');
	assert.equal(await notifs.create('', { title: 'AutoEmpty' }), 'uuid-1');
	assert.equal(await notifs.create({ title: 'NoId' }), 'uuid-2');
	await notifs.update('explicit-id', { title: 'Updated' });
	assert.equal(await notifs.clear('explicit-id'), true);
	assert.deepEqual(await notifs.getAll(), { n1: true });

	// options were cloned, not passed by reference
	assert.notEqual(ctx.calls[0].args[1], opts);
	assert.deepEqual(ctx.calls[0].args, ['explicit-id', opts]);
	assert.deepEqual(ctx.calls[3].args, [
		'explicit-id',
		{ title: 'Updated' },
		true,
	]);

	const offscreen = mod.offscreenApi(ctx);
	assert.equal(offscreen.Reason.AUDIO_PLAYBACK, 'AUDIO_PLAYBACK');
	assert.equal(
		await offscreen.createDocument({ url: 'offscreen.html' }),
		undefined,
	);
	assert.equal(await offscreen.hasDocument(), true);
	assert.equal(await offscreen.closeDocument(), undefined);
	assert.deepEqual(ctx.calls.slice(6), [
		{ kind: 'hub', name: 'offscreen.create', args: ['offscreen.html'] },
		{ kind: 'hub', name: 'offscreen.has', args: [] },
		{ kind: 'hub', name: 'offscreen.close', args: [] },
	]);
});

test('permissionsApi and managementApi forward worker calls and preserve voidResult semantics', async () => {
	const ctx = makeCtx();
	const perms = mod.permissionsApi(ctx);
	const mgmt = mod.managementApi(ctx);

	assert.equal(await perms.contains({ permissions: ['storage'] }), true);
	assert.equal(await perms.addHostAccessRequest({}), undefined);
	assert.equal(await perms.removeHostAccessRequest({}), undefined);
	assert.equal(perms.onAdded.name, 'permissions.onAdded');

	assert.deepEqual(await mgmt.getSelf(), { id: 'a'.repeat(32) });
	assert.equal(await mgmt.setEnabled('id', false), undefined);
	assert.equal(await mgmt.uninstallSelf(), undefined);
	assert.equal(mgmt.onDisabled.name, 'management.onDisabled');

	assert.deepEqual(ctx.calls, [
		{
			kind: 'worker',
			area: 'permissions',
			name: 'contains',
			args: [{ permissions: ['storage'] }],
		},
		{ kind: 'worker', area: 'management', name: 'getSelf', args: [] },
		{
			kind: 'worker',
			area: 'management',
			name: 'setEnabled',
			args: ['id', false],
		},
		{ kind: 'worker', area: 'management', name: 'uninstallSelf', args: [] },
	]);
});
