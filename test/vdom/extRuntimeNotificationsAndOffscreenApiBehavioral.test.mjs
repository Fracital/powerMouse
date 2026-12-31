import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					notificationsApi,
					offscreenApi,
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
let nextUuid = 0;
mod.useNatives({
	randomUUID: () => `uuid-${++nextUuid}`,
	Promise,
	Error,
	TypeError,
	JSON,
	setTimeout,
	Reflect,
});

function makeCtx() {
	const hubCalls = [];
	const events = new Map();
	return {
		hubCalls,
		ext: { id: 'a'.repeat(32), manifest: {} },
		event(name) {
			let ev = events.get(name);
			if (!ev) events.set(name, (ev = new mod.ChromeEvent(this, name)));
			return ev;
		},
		hub: async (name, ...args) => {
			hubCalls.push({ name, args });
			return name === 'offscreen.has' ? true : undefined;
		},
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
	};
}

test('notificationsApi generates IDs when omitted or empty and forwards update/clear/getAll', async () => {
	nextUuid = 0;
	const ctx = makeCtx();
	const n = mod.notificationsApi(ctx);

	assert.equal(await n.create({ title: 'A' }), 'uuid-1');
	assert.equal(await n.create('', { title: 'B' }), 'uuid-2');
	assert.equal(await n.create('custom-id', { title: 'C' }), 'custom-id');
	await n.update('custom-id', { title: 'D' });
	await n.clear('custom-id');
	await n.getAll();
	assert.equal(await n.getPermissionLevel(), 'granted');

	assert.deepEqual(ctx.hubCalls[0], {
		name: 'notify',
		args: ['uuid-1', { title: 'A' }],
	});
	assert.deepEqual(ctx.hubCalls[3], {
		name: 'notify',
		args: ['custom-id', { title: 'D' }, true],
	});
	assert.deepEqual(ctx.hubCalls[4], {
		name: 'notify.clear',
		args: ['custom-id'],
	});
});

test('offscreenApi normalizes document URL path and returns void for create/close', async () => {
	const ctx = makeCtx();
	const off = mod.offscreenApi(ctx);
	assert.equal(off.Reason.AUDIO_PLAYBACK, 'AUDIO_PLAYBACK');
	assert.equal(
		await off.createDocument({ url: '/offscreen/./page.html?x=1' }),
		undefined,
	);
	assert.equal(await off.hasDocument(), true);
	assert.equal(await off.closeDocument(), undefined);

	assert.deepEqual(ctx.hubCalls, [
		{ name: 'offscreen.create', args: ['offscreen/page.html'] },
		{ name: 'offscreen.has', args: [] },
		{ name: 'offscreen.close', args: [] },
	]);
});
