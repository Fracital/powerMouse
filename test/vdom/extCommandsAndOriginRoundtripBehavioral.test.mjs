import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					SHORTCUT_ERRORS,
					normalizeShortcut,
					shortcutOfKey,
				} from './src/extensions/commands.ts';
				export {
					extensionOfURL,
					cleanPath,
					chromeExtensionURL,
				} from './src/extensions/origin.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

const VALID_ID = 'abcdefghijklmnopabcdefghijklmnop';

test('normalizeShortcut and shortcutOfKey match Chrome accelerator rules', async () => {
	const { SHORTCUT_ERRORS, normalizeShortcut, shortcutOfKey } =
		await loadModules();

	assert.equal(normalizeShortcut('   '), '');
	assert.equal(normalizeShortcut('shift + control + y'), 'Ctrl+Shift+Y');
	assert.equal(normalizeShortcut('option+pgdwn'), 'Alt+PageDown');
	assert.equal(normalizeShortcut('cmd+ins'), 'Command+Insert');
	assert.equal(normalizeShortcut('macctrl+del'), 'Ctrl+Delete');
	assert.equal(normalizeShortcut('search+pgup'), 'Command+PageUp');
	assert.equal(normalizeShortcut('MediaPlayPause'), 'MediaPlayPause');

	assert.throws(
		() => normalizeShortcut('Ctrl+MediaPlayPause'),
		new RegExp(SHORTCUT_ERRORS.start),
	);
	assert.throws(
		() => normalizeShortcut('Ctrl+Alt+A'),
		new RegExp(SHORTCUT_ERRORS.tooMany),
	);
	assert.throws(
		() => normalizeShortcut('Shift+A'),
		new RegExp(SHORTCUT_ERRORS.start),
	);
	assert.throws(
		() => normalizeShortcut('Ctrl+A+B'),
		new RegExp(SHORTCUT_ERRORS.character),
	);
	assert.throws(
		() => normalizeShortcut('Ctrl'),
		new RegExp(SHORTCUT_ERRORS.character),
	);

	assert.equal(
		shortcutOfKey({ ctrlKey: true, altKey: true, code: 'KeyA' }),
		'',
	);
	assert.equal(shortcutOfKey({ code: 'MediaTrackNext' }), 'MediaNextTrack');
	assert.equal(shortcutOfKey({ shiftKey: true, code: 'MediaTrackNext' }), '');
	assert.equal(shortcutOfKey({ ctrlKey: true, code: 'MediaPlayPause' }), '');
	assert.equal(
		shortcutOfKey({ ctrlKey: true, shiftKey: true, code: 'KeyK' }),
		'Ctrl+Shift+K',
	);
	assert.equal(shortcutOfKey({ altKey: true, code: 'Digit5' }), 'Alt+5');
	assert.equal(shortcutOfKey({ metaKey: true, code: 'ArrowUp' }), 'Command+Up');
	assert.equal(shortcutOfKey({ ctrlKey: true, key: 'z' }), 'Ctrl+Z');
});

test('extensionOfURL, cleanPath, and chromeExtensionURL normalize extension URLs and paths', async () => {
	const { extensionOfURL, cleanPath, chromeExtensionURL } = await loadModules();

	assert.equal(
		extensionOfURL(`CHROME-EXTENSION://${VALID_ID.toUpperCase()}/popup.html`),
		VALID_ID,
	);
	assert.equal(extensionOfURL(`https://${VALID_ID}.invalid/a.js`), VALID_ID);
	assert.equal(extensionOfURL(`http://${VALID_ID}.invalid/a.js`), null);
	assert.equal(extensionOfURL(`https://${VALID_ID}.invalid:8443/a.js`), null);
	assert.equal(extensionOfURL(`https://${'q'.repeat(32)}.invalid/a.js`), null);
	assert.equal(extensionOfURL('https://example.com/a.js'), null);

	assert.equal(cleanPath('///a/./b/../c?x=1#h'), 'a/c');
	assert.equal(cleanPath('../../root/file.js#frag'), 'root/file.js');
	assert.equal(cleanPath('?only=query'), '');

	assert.equal(
		chromeExtensionURL(VALID_ID, '/a/../b.html?q=1#top'),
		`chrome-extension://${VALID_ID}/b.html?q=1#top`,
	);
	assert.equal(
		chromeExtensionURL(VALID_ID, '//x'),
		`chrome-extension://${VALID_ID}//x`,
	);
	assert.equal(
		chromeExtensionURL(VALID_ID, 'https://example.com'),
		`chrome-extension://${VALID_ID}/https://example.com`,
	);
	assert.equal(
		chromeExtensionURL(VALID_ID, null),
		`chrome-extension://${VALID_ID}/`,
	);
});
