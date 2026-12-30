import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadApiBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { alarmsApi, scriptingApi, actionApi, i18nApi } from './src/extensions/runtime/api.ts';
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

const mod = await loadApiBundle();
mod.useNatives({
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	structuredClone: globalThis.structuredClone.bind(globalThis),
	language: 'en-US',
	languages: ['en-US', 'en'],
	callback: (fn) => fn,
});

function makeCtx() {
	const calls = [];
	const events = new Map();
	const event = (name) => {
		if (!events.has(name)) {
			events.set(name, {
				dispatch(args) {
					calls.push({ kind: 'event', name, args });
				},
			});
		}
		return events.get(name);
	};
	return {
		calls,
		tabs: new Map(),
		peers: new Map(),
		ext: {
			id: 'abcdefabcdefabcdefabcdefabcdefab',
			uiLocale: 'en',
			base: 'chrome-extension://abcdefabcdefabcdefabcdefabcdefab/',
			manifest: { name: 'Test Ext', version: '1.0' },
			messages: {},
		},
		sync: (fn) => fn,
		method:
			(fn) =>
			async (...args) =>
				fn(...args),
		event,
		worker: async (ns, method, ...args) => {
			calls.push({ kind: 'worker', ns, method, args });
			return null;
		},
		frame: async (ns, method, ...args) => {
			calls.push({ kind: 'frame', ns, method, args });
			return null;
		},
		hub: async (name, ...args) => {
			calls.push({ kind: 'hub', name, args });
			return null;
		},
	};
}

test('alarmsApi clamps non-finite when/delay/period and clears timers cleanly', async () => {
	const ctx = makeCtx();
	const alarms = mod.alarmsApi(ctx);

	await alarms.create('bad-period', {
		when: Number.NaN,
		periodInMinutes: Number.POSITIVE_INFINITY,
	});
	const a1 = await alarms.get('bad-period');
	assert.ok(a1 && a1.name === 'bad-period');
	assert.equal(Number.isFinite(a1.scheduledTime), true);
	assert.equal('periodInMinutes' in a1, false);

	await alarms.create('neg-period', {
		delayInMinutes: 1e12,
		periodInMinutes: -5,
	});
	const a2 = await alarms.get('neg-period');
	assert.ok(a2 && a2.name === 'neg-period');
	assert.equal(Number.isFinite(a2.scheduledTime), true);
	assert.equal('periodInMinutes' in a2, false);

	await alarms.create('valid-period', {
		delayInMinutes: 60,
		periodInMinutes: 15,
	});
	const a3 = await alarms.get('valid-period');
	assert.equal(a3.periodInMinutes, 15);

	const all = await alarms.getAll();
	assert.equal(all.length, 3);
	assert.equal(await alarms.clear('bad-period'), true);
	assert.equal(await alarms.clear('missing'), false);
	await alarms.clearAll();
	assert.equal((await alarms.getAll()).length, 0);
});

test('scriptingApi validates func/files and integer tabId', async () => {
	const ctx = makeCtx();
	const scripting = mod.scriptingApi(ctx);

	await assert.rejects(
		() => scripting.executeScript({ target: { tabId: 1 } }),
		/Exactly one of func and files/,
	);

	await assert.rejects(
		() =>
			scripting.executeScript({
				target: { tabId: 1.5 },
				files: ['content.js'],
			}),
		/target tab is required/i,
	);

	await assert.rejects(
		() =>
			scripting.executeScript({
				target: { tabId: Number.NaN },
				files: ['content.js'],
			}),
		/target tab is required/i,
	);

	await assert.rejects(
		() =>
			scripting.executeScript({
				target: { tabId: 42 },
				files: ['content.js'],
			}),
		/Extension manifest must request permission/i,
	);
	assert.equal(ctx.calls.length, 1);
	assert.equal(ctx.calls[0].kind, 'worker');
	assert.equal(ctx.calls[0].ns, 'execute');
});

test('actionApi setBadgeBackgroundColor rejects Object.prototype color names and accepts valid colors', async () => {
	const ctx = makeCtx();
	const action = mod.actionApi(ctx, 'action');

	await assert.rejects(
		() => action.setBadgeBackgroundColor({ color: '__proto__' }),
		/color specification could not be parsed/i,
	);
	await assert.rejects(
		() => action.setBadgeBackgroundColor({ color: 'toString' }),
		/color specification could not be parsed/i,
	);
	await action.setBadgeBackgroundColor({ color: 'red' });
	await action.setBadgeBackgroundColor({ color: [10, 20, 30, 255] });

	const sent = ctx.calls
		.filter((c) => c.kind === 'hub' && c.name === 'action.set')
		.map((c) => c.args[1]?.badgeColor);
	assert.deepEqual(sent, ['#ff0000', 'rgba(10, 20, 30, 1)']);
});

test('i18nApi getMessage returns special built-in placeholders', () => {
	const ctx = makeCtx();
	const i18n = mod.i18nApi(ctx);

	assert.equal(i18n.getMessage('@@extension_id'), ctx.ext.id);
	assert.equal(i18n.getMessage('@@ui_locale'), 'en');
	assert.equal(i18n.getMessage('@@bidi_dir'), 'ltr');
});
