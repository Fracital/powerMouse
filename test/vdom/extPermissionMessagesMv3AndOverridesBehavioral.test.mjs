import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { permissionMessages } from './src/extensions/permissionMessages.ts';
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
const identityRegistry = (h) => h;

test('permissionMessages drops MV3 host patterns in permissions while keeping host_permissions and MV2 hosts', () => {
	const mv3Dropped = mod.permissionMessages(
		{
			manifest_version: 3,
			permissions: ['https://ignored.example/*'],
			host_permissions: ['https://kept.example/*'],
		},
		identityRegistry,
	);
	const mv3Text = mv3Dropped.map((m) => m.message).join(' ');
	assert.equal(mv3Text.includes('ignored.example'), false);
	assert.equal(mv3Text.includes('kept.example'), true);

	const mv2Kept = mod.permissionMessages(
		{
			manifest_version: 2,
			permissions: ['https://kept-mv2.example/*'],
		},
		identityRegistry,
	);
	const mv2Text = mv2Kept.map((m) => m.message).join(' ');
	assert.equal(mv2Text.includes('kept-mv2.example'), true);
});

test('permissionMessages handles devtools_page, newtab override, and settings overrides host extraction', () => {
	const msgs = mod.permissionMessages(
		{
			manifest_version: 3,
			devtools_page: 'devtools.html',
			chrome_url_overrides: { newtab: 'newtab.html' },
			chrome_settings_overrides: {
				homepage: 'https://home.example/start',
				search_provider: {
					search_url: 'https://search.example/?q={searchTerms}',
				},
				startup_pages: [42, 'not-a-valid-url'],
			},
		},
		identityRegistry,
	);
	const allText = msgs.map((m) => m.message).join('\n');
	assert.ok(allText.includes('home.example'));
	assert.ok(allText.includes('search.example'));
	assert.ok(allText.includes('not-a-valid-url'));
	assert.ok(msgs.length >= 4);
});
