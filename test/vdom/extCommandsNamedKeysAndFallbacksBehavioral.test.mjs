import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					ACTION_COMMANDS,
					ACTION_DESCRIPTION,
					normalizeShortcut,
					shortcutOfKey,
					suggestedShortcut,
				} from './src/extensions/commands.ts';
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

test('shortcutOfKey maps named codes, ignores bare non-media keys, and formats modifiers in Chrome order', () => {
	assert.deepEqual(mod.ACTION_COMMANDS, [
		'_execute_action',
		'_execute_browser_action',
		'_execute_page_action',
	]);
	assert.equal(mod.ACTION_DESCRIPTION, 'Activate the extension');

	assert.equal(
		mod.shortcutOfKey({ ctrlKey: true, code: 'ArrowUp' }),
		'Ctrl+Up',
	);
	assert.equal(mod.shortcutOfKey({ altKey: true, code: 'Comma' }), 'Alt+Comma');
	assert.equal(
		mod.shortcutOfKey({ metaKey: true, shiftKey: true, code: 'Period' }),
		'Command+Shift+Period',
	);
	assert.equal(
		mod.shortcutOfKey({ ctrlKey: true, code: 'Space' }),
		'Ctrl+Space',
	);
	assert.equal(mod.shortcutOfKey({ ctrlKey: true, code: 'Tab' }), 'Ctrl+Tab');
	assert.equal(mod.shortcutOfKey({ code: 'KeyA' }), '');
	assert.equal(
		mod.shortcutOfKey({ ctrlKey: true, code: 'MediaPlayPause' }),
		'',
	);
});

test('normalizeShortcut accepts aliases and suggestedShortcut handles string, fallback, and undefined', () => {
	assert.equal(normalizeAlias('ctrl+ins'), 'Ctrl+Insert');
	assert.equal(normalizeAlias('alt+del'), 'Alt+Delete');
	assert.equal(normalizeAlias('option+pgup'), 'Alt+PageUp');
	assert.equal(normalizeAlias('macctrl+home'), 'Ctrl+Home');

	assert.equal(mod.suggestedShortcut('Ctrl+Shift+K', 'linux'), 'Ctrl+Shift+K');
	assert.equal(
		mod.suggestedShortcut({ default: 'Ctrl+Y' }, 'chromeos'),
		'Ctrl+Y',
	);
	assert.equal(mod.suggestedShortcut(undefined, 'windows'), '');
});

function normalizeAlias(input) {
	return mod.normalizeShortcut(input);
}
