import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/extensions/origin.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const {
	extensionOrigin,
	extensionURL,
	extensionOfHost,
	extensionOfURL,
	resolveExtensionURL,
	displayExtensionURL,
	displayExtensionOrigin,
	chromeExtensionURL,
	cleanPath,
} = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#ext-origin-w775`
);

const ID = 'abcdefghijklmnopabcdefghijklmnop';
const ID_UPPER = ID.toUpperCase();

test('extensionOrigin, extensionURL, extensionOfHost, and extensionOfURL handle valid and edge inputs', () => {
	assert.equal(extensionOrigin(ID), `https://${ID}.invalid`);
	assert.equal(
		extensionURL(ID, '///popup.html'),
		`https://${ID}.invalid/popup.html`,
	);

	assert.equal(extensionOfHost(`${ID}.invalid`), ID);
	assert.equal(extensionOfHost(`${ID_UPPER}.invalid`), null);
	assert.equal(extensionOfHost(`q${ID.slice(1)}.invalid`), null);
	assert.equal(extensionOfHost(`${ID}.example`), null);
	assert.equal(extensionOfHost(`${ID.slice(1)}.invalid`), null);

	assert.equal(extensionOfURL(`chrome-extension://${ID}/bg.js`), ID);
	assert.equal(extensionOfURL(`CHROME-EXTENSION://${ID_UPPER}`), ID);
	assert.equal(extensionOfURL(`https://${ID}.invalid/bg.js?a=1#h`), ID);
	assert.equal(extensionOfURL(`HTTPS://${ID_UPPER}.INVALID/bg.js`), ID);
	assert.equal(extensionOfURL(`http://${ID}.invalid/bg.js`), null);
	assert.equal(extensionOfURL(`https://${ID}.invalid:8443/bg.js`), null);
	assert.equal(extensionOfURL(`https://example.com/${ID}.invalid`), null);
	assert.equal(extensionOfURL('short'), null);
});

test('resolve, display, chromeExtensionURL, and cleanPath normalize extension URLs and paths', () => {
	assert.equal(
		resolveExtensionURL(`CHROME-EXTENSION://${ID_UPPER}/ui/app.html`),
		`https://${ID}.invalid/ui/app.html`,
	);
	assert.equal(
		resolveExtensionURL('https://example.com/x'),
		'https://example.com/x',
	);

	assert.equal(
		displayExtensionURL(`https://${ID}.invalid/a/b?x=1#top`),
		`chrome-extension://${ID}/a/b?x=1#top`,
	);
	assert.equal(
		displayExtensionURL(`https://${ID}.invalid:444/a`),
		`https://${ID}.invalid:444/a`,
	);
	assert.equal(
		displayExtensionOrigin(`https://${ID}.invalid`),
		`chrome-extension://${ID}`,
	);
	assert.equal(
		displayExtensionOrigin('https://example.com'),
		'https://example.com',
	);

	assert.equal(
		chromeExtensionURL(ID, '/a/./b/../c.js?v=1#frag'),
		`chrome-extension://${ID}/a/c.js?v=1#frag`,
	);
	assert.equal(
		chromeExtensionURL(ID, 'https://other.example/x'),
		`chrome-extension://${ID}/https://other.example/x`,
	);

	assert.equal(cleanPath('/../../a/./b/../c.js?q=1#h'), 'a/c.js');
	assert.equal(cleanPath('///'), '');
});
