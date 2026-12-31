import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { scriptingApi, commandsApi } from './src/extensions/runtime/api.ts';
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
	Error: globalThis.Error,
	TypeError: globalThis.TypeError,
	Promise: globalThis.Promise,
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

function makeCtx({ failCommands = false } = {}) {
	const calls = [];
	const events = new Map();
	return {
		calls,
		ext: {
			id: 'a'.repeat(32),
			name: 'ScriptCmdExt',
			shortcuts: { toggle: 'Ctrl+Shift+Y' },
			manifest: {
				manifest_version: 3,
				commands: {
					toggle: { description: 'Toggle UI' },
					open: {},
				},
			},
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
		worker: async (area, name, ...args) => {
			calls.push({ area, name, args });
			if (area === 'commands' && name === 'getAll') {
				if (failCommands) throw new Error('worker down');
				return [
					{ name: 'toggle', description: 'Toggle UI', shortcut: 'Alt+T' },
				];
			}
			if (area === 'scripting' && name === 'getRegisteredContentScripts') {
				return [{ id: 's1' }];
			}
			return 'ignored-for-void';
		},
	};
}

test('scriptingApi exposes enums, rejects missing func/files, and forwards cloned content script ops', async () => {
	const ctx = makeCtx();
	const scripting = mod.scriptingApi(ctx);

	assert.equal(scripting.ExecutionWorld.ISOLATED, 'ISOLATED');
	assert.equal(scripting.ExecutionWorld.MAIN, 'MAIN');
	assert.equal(scripting.StyleOrigin.AUTHOR, 'AUTHOR');

	await assert.rejects(
		() => scripting.executeScript({ target: { tabId: 1 } }),
		/Exactly one of func and files must be specified\./,
	);

	const scripts = [
		{ id: 's1', matches: ['https://example.com/*'], js: ['cs.js'] },
	];
	assert.equal(await scripting.registerContentScripts(scripts), undefined);
	assert.deepEqual(await scripting.getRegisteredContentScripts(), [
		{ id: 's1' },
	]);
	assert.equal(await scripting.updateContentScripts(scripts), undefined);
	assert.equal(await scripting.unregisterContentScripts(), undefined);
	assert.equal(
		await scripting.unregisterContentScripts({ ids: ['s1'] }),
		undefined,
	);

	assert.notEqual(ctx.calls[0].args[0], scripts);
	assert.deepEqual(ctx.calls, [
		{ area: 'scripting', name: 'registerContentScripts', args: [scripts] },
		{ area: 'scripting', name: 'getRegisteredContentScripts', args: [null] },
		{ area: 'scripting', name: 'updateContentScripts', args: [scripts] },
		{ area: 'scripting', name: 'unregisterContentScripts', args: [null] },
		{
			area: 'scripting',
			name: 'unregisterContentScripts',
			args: [{ ids: ['s1'] }],
		},
	]);
});

test('commandsApi getAll returns worker result or falls back to manifest commands and shortcuts', async () => {
	const okCtx = makeCtx({ failCommands: false });
	const okCmds = mod.commandsApi(okCtx);
	assert.equal(okCmds.onCommand.name, 'commands.onCommand');
	assert.deepEqual(await okCmds.getAll(), [
		{ name: 'toggle', description: 'Toggle UI', shortcut: 'Alt+T' },
	]);

	const fbCtx = makeCtx({ failCommands: true });
	const fbCmds = mod.commandsApi(fbCtx);
	assert.deepEqual(await fbCmds.getAll(), [
		{ name: 'toggle', description: 'Toggle UI', shortcut: 'Ctrl+Shift+Y' },
		{ name: 'open', description: '', shortcut: '' },
	]);
});
