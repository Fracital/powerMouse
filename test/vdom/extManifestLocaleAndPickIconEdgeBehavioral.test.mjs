import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					localeChain,
					specialMessages,
					localize,
					pickIcon,
				} from './src/extensions/manifest.ts';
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

test('localeChain, specialMessages, and localize handle deduplication and missing keys', () => {
	assert.deepEqual(mod.localeChain('en', 'fr-CA'), ['fr_CA', 'fr', 'en']);
	assert.deepEqual(mod.localeChain('en', 'en'), ['en']);
	assert.deepEqual(mod.localeChain(undefined, 'de-AT'), ['de_AT', 'de']);

	const special = mod.specialMessages('ext-id-1', 'en');
	assert.equal(special['@@extension_id'], 'ext-id-1');
	assert.equal(special['@@bidi_dir'], 'ltr');

	const catalogs = [{ title: { message: 'My App' } }];
	assert.equal(mod.localize('plain text', catalogs, special), 'plain text');
	assert.equal(
		mod.localize(
			'__MSG_title__ (__MSG_@@extension_id__) __MSG_unknown__',
			catalogs,
			special,
		),
		'My App (ext-id-1) __MSG_unknown__',
	);
});

test('pickIcon handles string, missing, nearest-above, largest fallback, and non-finite keys', () => {
	assert.equal(mod.pickIcon(undefined), null);
	assert.equal(mod.pickIcon('icon.png'), 'icon.png');
	assert.equal(
		mod.pickIcon(
			{ bad: 'nope.png', 16: '16.png', 48: '48.png', 128: '128.png' },
			32,
		),
		'48.png',
	);
	assert.equal(mod.pickIcon({ 16: '16.png', 24: '24.png' }, 64), '24.png');
	assert.equal(mod.pickIcon({ bad: 'nope.png' }, 32), null);
});
