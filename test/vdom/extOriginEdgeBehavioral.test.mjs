import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					extensionOrigin,
					extensionURL,
					extensionOfHost,
					extensionOfURL,
					resolveExtensionURL,
					displayExtensionURL,
					displayExtensionOrigin,
					chromeExtensionURL,
					cleanPath,
				} from './src/extensions/origin.ts';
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
const ID = 'abcdefghijklmnopabcdefghijklmnop';
const UPPER_ID = ID.toUpperCase();

test('extensionOfHost, extensionOfURL, resolveExtensionURL, displayExtensionURL, and displayExtensionOrigin handle case and port guards', () => {
	assert.equal(mod.extensionOrigin(ID), `https://${ID}.invalid`);
	assert.equal(
		mod.extensionURL(ID, '///a/b.js'),
		`https://${ID}.invalid/a/b.js`,
	);

	assert.equal(mod.extensionOfHost(`${ID}.invalid`), ID);
	assert.equal(mod.extensionOfHost(`${UPPER_ID}.invalid`), null);
	assert.equal(mod.extensionOfHost('a'.repeat(31) + 'z.invalid'), null);

	assert.equal(mod.extensionOfURL(`CHROME-EXTENSION://${UPPER_ID}/p.html`), ID);
	assert.equal(mod.extensionOfURL(`https://${ID}.invalid/p.html?x=1#h`), ID);
	assert.equal(mod.extensionOfURL(`https://${ID}.invalid:444/p.html`), null);
	assert.equal(mod.extensionOfURL(`http://${ID}.invalid/p.html`), null);
	assert.equal(mod.extensionOfURL('https://example.com/short'), null);

	assert.equal(
		mod.resolveExtensionURL(`CHROME-EXTENSION://${UPPER_ID}/js/bg.js`),
		`https://${ID}.invalid/js/bg.js`,
	);
	assert.equal(
		mod.resolveExtensionURL('https://example.com/a.js'),
		'https://example.com/a.js',
	);

	assert.equal(
		mod.displayExtensionURL(`HTTPS://${UPPER_ID}.invalid/opt.html?k=1#s`),
		`chrome-extension://${ID}/opt.html?k=1#s`,
	);
	assert.equal(
		mod.displayExtensionURL(`https://${ID}.invalid:8443/opt.html`),
		`https://${ID}.invalid:8443/opt.html`,
	);

	assert.equal(
		mod.displayExtensionOrigin(`https://${ID}.invalid`),
		`chrome-extension://${ID}`,
	);
	assert.equal(
		mod.displayExtensionOrigin('https://example.com'),
		'https://example.com',
	);
});

test('chromeExtensionURL strips one leading slash and cleanPath clamps dot segments and query/hash', () => {
	assert.equal(
		mod.chromeExtensionURL(ID, '/a/../b.html?x=1#h'),
		`chrome-extension://${ID}/b.html?x=1#h`,
	);
	assert.equal(
		mod.chromeExtensionURL(ID, '//two/slashes'),
		`chrome-extension://${ID}//two/slashes`,
	);
	assert.equal(mod.chromeExtensionURL(ID, null), `chrome-extension://${ID}/`);

	assert.equal(mod.cleanPath('/../../a/./b/../c.js?v=1#top'), 'a/c.js');
	assert.equal(mod.cleanPath('a/b#frag?q=1'), 'a/b');
	assert.equal(mod.cleanPath('///..'), '');
});
