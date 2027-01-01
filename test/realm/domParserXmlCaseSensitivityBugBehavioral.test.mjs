import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadDomCore() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/mdnDomCore.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('XML DOMParser documents match querySelector, querySelectorAll, and getElementsByTagName case-sensitively', async () => {
	const { VirtualDOMParser } = await loadDomCore();
	const parser = new VirtualDOMParser();
	const xmlDoc = parser.parseFromString(
		'<Root><Foo id="upper"/><foo id="lower"/></Root>',
		'application/xml',
	);

	assert.equal(xmlDoc.querySelector('Foo')?.id, 'upper');
	assert.equal(xmlDoc.querySelector('foo')?.id, 'lower');
	assert.equal(xmlDoc.querySelector('FOO'), null);

	assert.deepEqual(
		Array.from(xmlDoc.querySelectorAll('Foo'), (el) => el.id),
		['upper'],
	);
	assert.deepEqual(
		Array.from(xmlDoc.querySelectorAll('foo'), (el) => el.id),
		['lower'],
	);
	assert.equal(xmlDoc.querySelectorAll('FOO').length, 0);

	assert.deepEqual(
		Array.from(xmlDoc.getElementsByTagName('Foo'), (el) => el.id),
		['upper'],
	);
	assert.deepEqual(
		Array.from(xmlDoc.getElementsByTagName('foo'), (el) => el.id),
		['lower'],
	);
	assert.equal(xmlDoc.getElementsByTagName('FOO').length, 0);
	assert.equal(xmlDoc.getElementsByTagName('*').length, 3);

	// HTML documents remain ASCII case-insensitive
	const htmlDoc = parser.parseFromString(
		'<html><body><div id="d"></div></body></html>',
		'text/html',
	);
	assert.equal(htmlDoc.querySelector('DIV')?.id, 'd');
	assert.equal(htmlDoc.getElementsByTagName('DIV').length, 1);
});
