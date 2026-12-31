import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadWebstore() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-webstore-mgmt-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'webstore.mjs');
	await esbuild.build({
		entryPoints: ['src/server/extensions/webstore.ts'],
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

test('server extensions webstore: managementInfo and warningsOf', async () => {
	const { mod, cleanup } = await loadWebstore();
	try {
		const id = 'a'.repeat(32);
		const info = mod.managementInfo({
			record: {
				id,
				enabled: true,
				source: 'webstore',
				policy: false,
				manifest: {
					name: 'StoreExt',
					version: '1.2.3',
					version_name: '1.2.3-beta',
					offline_enabled: true,
				},
			},
			manifest: {
				name: 'StoreExt',
				short_name: 'Store',
				description: 'Demo',
				version: '1.2.3',
				options_ui: { page: '/opts/index.html' },
				icons: { 128: 'i128.png', 16: 'i16.png' },
			},
			granted: new Set(['tabs', 'alarms', 'https://b.example/*', '<all_urls>']),
			theme: false,
		});

		const keys = Object.keys(info);
		assert.deepEqual(keys, [...keys].sort());
		assert.equal(info.id, id);
		assert.equal(info.name, 'StoreExt');
		assert.equal(info.shortName, 'Store');
		assert.equal(info.versionName, '1.2.3-beta');
		assert.equal(info.mayDisable, true);
		assert.equal('mayEnable' in info, false);
		assert.equal('disabledReason' in info, false);
		assert.equal(info.type, 'extension');
		assert.equal(info.offlineEnabled, true);
		assert.equal(
			info.homepageUrl,
			`https://chromewebstore.google.com/detail/${id}`,
		);
		assert.equal(typeof info.updateUrl, 'string');
		assert.equal(info.optionsUrl, `chrome-extension://${id}/opts/index.html`);
		assert.deepEqual(info.permissions, ['alarms', 'tabs']);
		assert.deepEqual(info.hostPermissions, [
			'<all_urls>',
			'https://b.example/*',
		]);
		assert.deepEqual(info.icons, [
			{ size: 16, url: `chrome://extension-icon/${id}/16/0` },
			{ size: 128, url: `chrome://extension-icon/${id}/128/0` },
		]);
		assert.equal(info.installType, 'normal');

		// Disabled policy theme from unpacked source
		const disabled = mod.managementInfo({
			record: {
				id,
				enabled: false,
				source: 'unpacked',
				policy: true,
				manifest: { name: 'DarkTheme', homepage_url: 'https://theme.example' },
			},
			manifest: { name: 'DarkTheme' },
			granted: new Set(),
			theme: true,
		});
		assert.equal(disabled.type, 'theme');
		assert.equal(disabled.mayDisable, false);
		assert.equal(disabled.mayEnable, false);
		assert.equal(disabled.disabledReason, 'unknown');
		assert.equal(disabled.installType, 'admin');
		assert.equal(disabled.homepageUrl, 'https://theme.example');
		assert.equal('updateUrl' in disabled, false);
		assert.equal('icons' in disabled, false);
		assert.equal(disabled.versionName, '');

		// warningsOf returns permission warning list for host/API permissions
		const warnings = mod.warningsOf({
			manifest_version: 3,
			permissions: ['tabs'],
			host_permissions: ['https://example.org/*'],
		});
		assert.equal(Array.isArray(warnings), true);
		assert.equal(warnings.length > 0, true);
	} finally {
		cleanup();
	}
});
