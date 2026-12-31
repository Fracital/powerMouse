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
const identity = (host) => host;

test('permissionMessages drops MV3 hosts inside permissions but accepts MV2 hosts', () => {
	const mv3 = mod.permissionMessages(
		{
			manifest_version: 3,
			permissions: ['https://ignored.example/*', 'storage'],
		},
		identity,
	);
	assert.equal(
		mv3.some((m) => m.message.includes('ignored.example')),
		false,
	);

	const mv2 = mod.permissionMessages(
		{
			manifest_version: 2,
			permissions: ['https://kept.example/*'],
		},
		identity,
	);
	assert.equal(
		mv2.some((m) => m.message.includes('kept.example')),
		true,
	);
});

test('permissionMessages covers devtools_page, newtab override, and chrome_settings_overrides', () => {
	const msgs = mod.permissionMessages(
		{
			manifest_version: 3,
			devtools_page: 'devtools.html',
			chrome_url_overrides: { newtab: 'newtab.html' },
			chrome_settings_overrides: {
				homepage: 'https://home.example/index',
				search_provider: {
					search_url: 'https://search.example/?q={searchTerms}',
				},
				startup_pages: ['https://start.example/'],
			},
		},
		identity,
	);
	const text = msgs.map((m) => m.message).join('\n');
	assert.match(text, /all websites/i);
	assert.match(text, /new tab/i);
	assert.match(text, /home\.example/);
	assert.match(text, /search\.example/);
	assert.match(text, /start\.example/);
});
