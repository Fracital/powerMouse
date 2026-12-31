import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCommands() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					ACTION_COMMANDS,
					ACTION_DESCRIPTION,
					normalizeShortcut,
					SHORTCUT_ERRORS,
					shortcutOfKey,
					shortcutPlatform,
					suggestedShortcut,
				} from './src/extensions/commands.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('normalizeShortcut formats modifiers in Chrome order, accepts aliases, and rejects invalid combos', async () => {
	const {
		ACTION_COMMANDS,
		ACTION_DESCRIPTION,
		normalizeShortcut,
		SHORTCUT_ERRORS,
	} = await loadCommands();

	assert.deepEqual(ACTION_COMMANDS, [
		'_execute_action',
		'_execute_browser_action',
		'_execute_page_action',
	]);
	assert.equal(ACTION_DESCRIPTION, 'Activate the extension');
	assert.equal(normalizeShortcut('   '), '');
	assert.equal(normalizeShortcut('shift + control + y'), 'Ctrl+Shift+Y');
	assert.equal(normalizeShortcut('Option+Cmd+pgdwn'), 'Alt+Command+PageDown');
	assert.equal(normalizeShortcut('MacCtrl+ins'), 'Ctrl+Insert');
	assert.equal(normalizeShortcut('MediaPlayPause'), 'MediaPlayPause');

	assert.throws(() => normalizeShortcut('Ctrl+Alt+Y'), {
		message: SHORTCUT_ERRORS.tooMany,
	});
	assert.throws(() => normalizeShortcut('Shift+Y'), {
		message: SHORTCUT_ERRORS.start,
	});
	assert.throws(() => normalizeShortcut('Ctrl+MediaStop'), {
		message: SHORTCUT_ERRORS.start,
	});
	assert.throws(() => normalizeShortcut('Ctrl+'), {
		message: SHORTCUT_ERRORS.character,
	});
	assert.throws(() => normalizeShortcut('Ctrl+A+B'), {
		message: SHORTCUT_ERRORS.character,
	});
});

test('shortcutOfKey, suggestedShortcut, and shortcutPlatform match Chrome behavior', async () => {
	const { shortcutOfKey, shortcutPlatform, suggestedShortcut } =
		await loadCommands();

	assert.equal(
		shortcutOfKey({ ctrlKey: true, shiftKey: true, code: 'KeyK' }),
		'Ctrl+Shift+K',
	);
	assert.equal(shortcutOfKey({ altKey: true, code: 'Digit5' }), 'Alt+5');
	assert.equal(shortcutOfKey({ metaKey: true, code: 'ArrowUp' }), 'Command+Up');
	assert.equal(shortcutOfKey({ ctrlKey: true, key: 'z' }), 'Ctrl+Z');
	assert.equal(shortcutOfKey({ code: 'MediaTrackNext' }), 'MediaNextTrack');
	assert.equal(shortcutOfKey({ shiftKey: true, code: 'MediaTrackNext' }), '');
	assert.equal(
		shortcutOfKey({ ctrlKey: true, altKey: true, code: 'KeyK' }),
		'',
	);
	assert.equal(shortcutOfKey({ ctrlKey: true, code: 'MediaPlayPause' }), '');

	assert.equal(
		suggestedShortcut(
			{ default: 'Ctrl+Shift+E', mac: 'Command+Shift+E' },
			'mac',
		),
		'Command+Shift+E',
	);
	assert.equal(suggestedShortcut({ default: 'Ctrl+Alt+X' }, 'linux'), '');
	assert.equal(suggestedShortcut('Alt+Home', 'windows'), 'Alt+Home');

	assert.equal(
		shortcutPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X)'),
		'mac',
	);
	assert.equal(shortcutPlatform('Mozilla/5.0 (X11; CrOS x86_64)'), 'chromeos');
	assert.equal(shortcutPlatform('Mozilla/5.0 (Windows NT 10.0)'), 'windows');
	assert.equal(shortcutPlatform('Mozilla/5.0 (X11; Linux x86_64)'), 'linux');
	assert.equal(shortcutPlatform('CustomBrowser/1.0'), 'default');
});
