import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadExtApiBundle() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-api-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'bundle.mjs');
	await esbuild.build({
		stdin: {
			contents: `
				export { errorText, extensionCommand } from './src/server/extensions/api.ts';
				export { ExtensionError } from './src/extensions/types.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server extensions api: errorText and extensionCommand dispatch', async () => {
	const { mod, cleanup } = await loadExtApiBundle();
	try {
		assert.equal(
			mod.errorText(new mod.ExtensionError('bad-zip', 'corrupt')),
			'[ext:bad-zip] corrupt',
		);
		assert.equal(mod.errorText(new Error('plain')), 'plain');
		assert.equal(mod.errorText(42), '42');

		const calls = [];
		const record = (name, ...args) => {
			calls.push([name, ...args]);
			return name;
		};
		const registry = {
			developerMode: true,
			ready: async () => record('ready'),
			sweepThemes: async () => record('sweepThemes'),
			install: async (cmd) => record('install', cmd.op),
			list: async () => record('list'),
			currentTheme: () => 't1',
			themePayload: async (t) => record('themePayload', t),
			themes: async () => record('themes'),
			resetTheme: async () => record('resetTheme'),
			infoOf: async (id) => record('infoOf', id),
			setEnabled: async (id, on) => record('setEnabled', id, on),
			remove: async (id) => record('remove', id),
			update: async (id) => record('update', id),
			storage: async (id, area, call, args) =>
				record('storage', id, area, call, args),
			dnrCall: async (id, call, args) => record('dnrCall', id, call, args),
			placeClient: (c, t) => record('placeClient', c, t),
			expectNavigation: (u, t) => record('expectNavigation', u, t),
			frameIdOf: (c) => record('frameIdOf', c),
			linkFrame: (c, p) => record('linkFrame', c, p),
			grantActiveTab: (id, t) => record('grantActiveTab', id, t),
			errors: async (id) => record('errors', id),
			clearErrors: async (id, ids) => record('clearErrors', id, ids),
			setCollectErrors: async (id, on) => record('setCollectErrors', id, on),
			setDeveloperMode: async (on) => record('setDeveloperMode', on),
			setSiteHosts: async (id, h) => record('setSiteHosts', id, h),
			commands: async () => record('commands'),
			setShortcut: async (id, n, s) => record('setShortcut', id, n, s),
			setCommandScope: async (id, n, s) => record('setCommandScope', id, n, s),
			reload: async (id) => record('reload', id),
			filesOf: async (id) => record('filesOf', id),
			setPinned: async (id, p) => record('setPinned', id, p),
			contentRules: async (id, r) => record('contentRules', id, r),
			setSiteAccess: async (id, a, u) => record('setSiteAccess', id, a, u),
		};
		const dl = async () => new Uint8Array();

		assert.equal(
			await mod.extensionCommand(registry, { op: 'list' }, dl),
			'list',
		);
		assert.equal(
			await mod.extensionCommand(registry, { op: 'theme' }, dl),
			'themePayload',
		);
		assert.equal(
			await mod.extensionCommand(
				registry,
				{ op: 'enable', id: 'e1', enabled: false },
				dl,
			),
			'setEnabled',
		);
		assert.equal(
			await mod.extensionCommand(registry, { op: 'developerMode' }, dl),
			true,
		);
		assert.equal(
			await mod.extensionCommand(
				registry,
				{ op: 'developerMode', on: false },
				dl,
			),
			'setDeveloperMode',
		);
		assert.equal(
			await mod.extensionCommand(
				registry,
				{ op: 'pin', id: 'e1', pinned: true },
				dl,
			),
			'setPinned',
		);
		assert.equal(
			await mod.extensionCommand(
				registry,
				{ op: 'clearErrors', id: 'e1', ids: ['1', 2] },
				dl,
			),
			undefined,
		);
		await assert.rejects(
			() => mod.extensionCommand(registry, { op: 'nope' }, dl),
			/\[ext:unsupported\] nope is not an extensions command\./,
		);

		assert.deepEqual(calls, [
			['sweepThemes'],
			['list'],
			['sweepThemes'],
			['themePayload', 't1'],
			['setEnabled', 'e1', false],
			['ready'],
			['setDeveloperMode', false],
			['setPinned', 'e1', true],
			['clearErrors', 'e1', [1, 2]],
		]);
	} finally {
		cleanup();
	}
});
