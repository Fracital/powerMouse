import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					normalizeShortcut,
					shortcutOfKey,
					shortcutPlatform,
					suggestedShortcut,
				} from './src/extensions/commands.ts';
				export {
					getMessage,
					localeChain,
					localize,
					normalizeMessages,
					parseLooseJson,
					parseManifest,
					pickIcon,
					specialMessages,
				} from './src/extensions/manifest.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('commands normalizeShortcut, shortcutOfKey, suggestedShortcut, and shortcutPlatform cover edge cases', async () => {
	const {
		normalizeShortcut,
		shortcutOfKey,
		shortcutPlatform,
		suggestedShortcut,
	} = await loadModules();

	assert.equal(normalizeShortcut('   '), '');
	assert.equal(
		normalizeShortcut('shift + cmd + pgdwn'),
		'Command+Shift+PageDown',
	);
	assert.equal(normalizeShortcut('MediaPlayPause'), 'MediaPlayPause');
	assert.throws(() => normalizeShortcut('Ctrl+MediaPlayPause'), /Ctrl or Alt/);
	assert.throws(() => normalizeShortcut('Ctrl+Alt+A'), /either Ctrl or Alt/);
	assert.throws(() => normalizeShortcut('Shift+A'), /Include either/);
	assert.throws(() => normalizeShortcut('Ctrl+'), /Type a letter/);
	assert.throws(() => normalizeShortcut('Ctrl+A+B'), /Type a letter/);

	assert.equal(
		shortcutOfKey({ ctrlKey: true, altKey: true, code: 'KeyA' }),
		'',
	);
	assert.equal(shortcutOfKey({ code: 'MediaTrackNext' }), 'MediaNextTrack');
	assert.equal(shortcutOfKey({ shiftKey: true, code: 'MediaTrackNext' }), '');
	assert.equal(
		shortcutOfKey({ altKey: true, shiftKey: true, code: 'Digit5' }),
		'Alt+Shift+5',
	);
	assert.equal(shortcutOfKey({ metaKey: true, key: 'k' }), 'Command+K');

	assert.equal(
		suggestedShortcut({ default: 'Ctrl+Y', mac: 'Command+Y' }, 'mac'),
		'Command+Y',
	);
	assert.equal(suggestedShortcut({ default: 'invalid-shortcut' }, 'linux'), '');

	assert.equal(
		shortcutPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X)'),
		'mac',
	);
	assert.equal(shortcutPlatform('Mozilla/5.0 (X11; CrOS x86_64)'), 'chromeos');
	assert.equal(shortcutPlatform('Mozilla/5.0 (Windows NT 10.0)'), 'windows');
	assert.equal(shortcutPlatform('Mozilla/5.0 (X11; Linux x86_64)'), 'linux');
	assert.equal(shortcutPlatform('CustomAgent/1.0'), 'default');
});

test('manifest parseLooseJson, parseManifest, i18n, and pickIcon cover edge cases', async () => {
	const {
		getMessage,
		localeChain,
		localize,
		normalizeMessages,
		parseLooseJson,
		parseManifest,
		pickIcon,
		specialMessages,
	} = await loadModules();

	assert.deepEqual(
		parseLooseJson(
			'\uFEFF{"a": 1, /* block */ // line\n "b": [1, 2, /* c */],}',
		),
		{ a: 1, b: [1, 2] },
	);
	assert.throws(() => parseManifest('{bad'), /not valid JSON/);
	assert.throws(() => parseManifest('{}'), /no "name"/);
	assert.throws(
		() => parseManifest('{"name":"x","manifest_version":4}'),
		/manifest_version 4/,
	);

	assert.deepEqual(localeChain('en', 'fr-CA'), ['fr_CA', 'fr', 'en']);
	const special = specialMessages('ext123', 'en_US');
	const catalogs = [
		normalizeMessages({
			Greet: {
				message: 'Hi $USER$ $$1',
				placeholders: { user: { content: '$1' } },
			},
		}),
	];
	assert.equal(getMessage(catalogs, 'greet', ['Ada'], special), 'Hi Ada $1');
	assert.equal(
		getMessage(catalogs, '@@extension_id', undefined, special),
		'ext123',
	);
	assert.equal(getMessage(catalogs, '@@unknown', undefined, special), '');
	assert.equal(
		localize('__MSG_GREET__ __MSG_MISSING__', catalogs, special),
		'Hi  $1 __MSG_MISSING__',
	);

	assert.equal(pickIcon(undefined), null);
	assert.equal(pickIcon('icon.png'), 'icon.png');
	assert.equal(
		pickIcon({ 16: '16.png', 48: '48.png', 128: '128.png' }, 32),
		'48.png',
	);
	assert.equal(pickIcon({ 16: '16.png', 24: '24.png' }, 64), '24.png');
});
