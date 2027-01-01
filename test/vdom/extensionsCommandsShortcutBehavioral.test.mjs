import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCommands() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/extensions/commands.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('normalizeShortcut canonicalizes modifiers, aliases, and media keys and enforces errors', async () => {
	const cmd = await loadCommands();

	assert.equal(cmd.normalizeShortcut('  '), '');
	assert.equal(cmd.normalizeShortcut('shift + ctrl + y'), 'Ctrl+Shift+Y');
	assert.equal(
		cmd.normalizeShortcut('Option + Command + pgdwn'),
		'Alt+Command+PageDown',
	);
	assert.equal(cmd.normalizeShortcut('MacCtrl+ins'), 'Ctrl+Insert');
	assert.equal(cmd.normalizeShortcut('Search+del'), 'Command+Delete');
	assert.equal(cmd.normalizeShortcut('MediaPlayPause'), 'MediaPlayPause');

	assert.throws(() => cmd.normalizeShortcut('Ctrl+Alt+K'), {
		message: cmd.SHORTCUT_ERRORS.tooMany,
	});
	assert.throws(() => cmd.normalizeShortcut('Shift+K'), {
		message: cmd.SHORTCUT_ERRORS.start,
	});
	assert.throws(() => cmd.normalizeShortcut('Ctrl+MediaStop'), {
		message: cmd.SHORTCUT_ERRORS.start,
	});
	assert.throws(() => cmd.normalizeShortcut('Ctrl+'), {
		message: cmd.SHORTCUT_ERRORS.character,
	});
	assert.throws(() => cmd.normalizeShortcut('Ctrl+A+B'), {
		message: cmd.SHORTCUT_ERRORS.character,
	});
});

test('shortcutOfKey, suggestedShortcut, and shortcutPlatform handle key events and manifests', async () => {
	const cmd = await loadCommands();

	assert.equal(
		cmd.shortcutOfKey({ ctrlKey: true, shiftKey: true, code: 'KeyK' }),
		'Ctrl+Shift+K',
	);
	assert.equal(cmd.shortcutOfKey({ altKey: true, code: 'Digit5' }), 'Alt+5');
	assert.equal(
		cmd.shortcutOfKey({ metaKey: true, code: 'ArrowUp' }),
		'Command+Up',
	);
	assert.equal(cmd.shortcutOfKey({ ctrlKey: true, key: 'z' }), 'Ctrl+Z');
	assert.equal(cmd.shortcutOfKey({ code: 'MediaTrackNext' }), 'MediaNextTrack');
	assert.equal(
		cmd.shortcutOfKey({ shiftKey: true, code: 'MediaTrackNext' }),
		'',
	);
	assert.equal(
		cmd.shortcutOfKey({ ctrlKey: true, altKey: true, code: 'KeyK' }),
		'',
	);
	assert.equal(
		cmd.shortcutOfKey({ ctrlKey: true, code: 'MediaPlayPause' }),
		'',
	);

	assert.equal(
		cmd.suggestedShortcut(
			{ default: 'Ctrl+Shift+Y', mac: 'Command+Shift+Y' },
			'mac',
		),
		'Command+Shift+Y',
	);
	assert.equal(
		cmd.suggestedShortcut({ default: 'Ctrl+Shift+Y' }, 'linux'),
		'Ctrl+Shift+Y',
	);
	assert.equal(cmd.suggestedShortcut({ default: 'Ctrl+Alt+X' }, 'linux'), '');
	assert.equal(cmd.suggestedShortcut('Alt+Shift+P', 'windows'), 'Alt+Shift+P');

	assert.equal(
		cmd.shortcutPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X)'),
		'mac',
	);
	assert.equal(
		cmd.shortcutPlatform('Mozilla/5.0 (X11; CrOS x86_64)'),
		'chromeos',
	);
	assert.equal(
		cmd.shortcutPlatform('Mozilla/5.0 (Windows NT 10.0)'),
		'windows',
	);
	assert.equal(
		cmd.shortcutPlatform('Mozilla/5.0 (X11; Linux x86_64)'),
		'linux',
	);
	assert.equal(cmd.shortcutPlatform('CustomBrowser/1.0'), 'default');
});
