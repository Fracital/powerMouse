import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCommands() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { normalizeShortcut, SHORTCUT_ERRORS } from './src/extensions/commands.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('normalizeShortcut fast path preserves canonical formatting, aliases, non-ASCII whitespace, and errors', async () => {
	const { normalizeShortcut, SHORTCUT_ERRORS } = await loadCommands();

	const valid = [
		['', ''],
		['   ', ''],
		['ctrl + shift + y', 'Ctrl+Shift+Y'],
		['CTRL+K', 'Ctrl+K'],
		['Control+0', 'Ctrl+0'],
		['MacCtrl+Alt+Z', null],
		['alt + shift + pagedown', 'Alt+Shift+PageDown'],
		['Option+PgUp', 'Alt+PageUp'],
		['Command+Shift+S', 'Command+Shift+S'],
		['Cmd+Ins', 'Command+Insert'],
		['Search+Del', 'Command+Delete'],
		['\u00a0ctrl\u00a0+\u00a0a\u00a0', 'Ctrl+A'],
		['MediaPlayPause', 'MediaPlayPause'],
		['mediastop', 'MediaStop'],
	];

	for (const [input, expected] of valid) {
		if (expected === null) {
			assert.throws(
				() => normalizeShortcut(input),
				new RegExp(SHORTCUT_ERRORS.tooMany),
			);
		} else {
			assert.equal(normalizeShortcut(input), expected, `for ${input}`);
		}
	}

	assert.throws(
		() => normalizeShortcut('Shift+Y'),
		new RegExp(SHORTCUT_ERRORS.start),
	);
	assert.throws(
		() => normalizeShortcut('Ctrl+MediaPlayPause'),
		new RegExp(SHORTCUT_ERRORS.start),
	);
	assert.throws(
		() => normalizeShortcut('Ctrl+A+B'),
		new RegExp(SHORTCUT_ERRORS.character),
	);
	assert.throws(
		() => normalizeShortcut('Ctrl+!'),
		new RegExp(SHORTCUT_ERRORS.character),
	);
	assert.throws(
		() => normalizeShortcut('Ctrl+'),
		new RegExp(SHORTCUT_ERRORS.character),
	);
});
