import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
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

const cmdMod = await loadTsModule('src/extensions/commands.ts');
const crxMod = await loadTsModule('src/extensions/crx.ts');
const originMod = await loadTsModule('src/extensions/origin.ts');

test('extensions commands normalizes shortcuts and detects platform', () => {
	assert.equal(cmdMod.normalizeShortcut('Ctrl+Shift+A'), 'Ctrl+Shift+A');
	assert.equal(cmdMod.normalizeShortcut('Command+k'), 'Command+K');
	assert.equal(
		cmdMod.shortcutPlatform('Mozilla/5.0 (Macintosh; Intel)'),
		'mac',
	);
	assert.equal(
		cmdMod.shortcutPlatform('Mozilla/5.0 (Windows NT 10.0)'),
		'windows',
	);
	assert.equal(cmdMod.shortcutPlatform('Mozilla/5.0 (X11; Linux)'), 'linux');
});

test('extensions crx computes deterministic IDs and detects Cr24 magic', async () => {
	const id = crxMod.idFromBytes(new Uint8Array(16).fill(0));
	assert.ok(crxMod.EXTENSION_ID.test(id));
	assert.equal(id, 'a'.repeat(32));

	const idText = await crxMod.idFromText('demo-extension');
	assert.ok(crxMod.EXTENSION_ID.test(idText));
	assert.equal(idText, await crxMod.idFromText('demo-extension'));

	const crxBytes = new Uint8Array(16);
	crxBytes.set([0x43, 0x72, 0x32, 0x34, 3, 0, 0, 0], 0);
	assert.equal(crxMod.isCrx(crxBytes), true);
	assert.equal(crxMod.isCrx(new Uint8Array([1, 2, 3, 4])), false);
	const plain = new Uint8Array([1, 2, 3, 4]);
	assert.deepEqual(crxMod.parseCrx(plain), {
		zip: plain,
		crxId: null,
		publicKey: null,
	});
});

test('extensions origin resolves, displays, and cleans extension URLs and paths', () => {
	const id = 'abcdefghijklmnopabcdefghijklmnop';
	assert.equal(originMod.extensionOrigin(id), `https://${id}.invalid`);
	assert.equal(
		originMod.extensionURL(id, '/popup.html'),
		`https://${id}.invalid/popup.html`,
	);
	assert.equal(originMod.extensionOfHost(`${id}.invalid`), id);
	assert.equal(originMod.extensionOfHost('example.com'), null);
	assert.equal(originMod.extensionOfURL(`chrome-extension://${id}/bg.js`), id);
	assert.equal(originMod.extensionOfURL(`https://${id}.invalid/bg.js`), id);
	assert.equal(
		originMod.resolveExtensionURL(`chrome-extension://${id}/popup.html`),
		`https://${id}.invalid/popup.html`,
	);
	assert.equal(
		originMod.displayExtensionURL(`https://${id}.invalid/popup.html`),
		`chrome-extension://${id}/popup.html`,
	);
	assert.equal(
		originMod.displayExtensionOrigin(`https://${id}.invalid`),
		`chrome-extension://${id}`,
	);
	assert.equal(originMod.cleanPath('/a/b/../c'), 'a/c');
});
