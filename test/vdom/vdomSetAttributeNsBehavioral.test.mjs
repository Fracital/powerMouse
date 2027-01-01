import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/vdom/VirtualDOM.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#vdom-set-attr-ns-w760`
);

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';

test('setAttributeNS sets namespaced and null-namespace attributes on SVG and HTML elements', () => {
	const doc = new VirtualDocument();
	const use = doc.createElementNS(SVG_NS, 'use');
	assert.equal(typeof use.setAttributeNS, 'function');

	use.setAttributeNS(XLINK_NS, 'xlink:href', '#icon');
	assert.equal(use.getAttribute('xlink:href'), '#icon');
	assert.equal(use.hasAttribute('xlink:href'), true);

	use.setAttributeNS(XML_NS, 'xml:lang', 'en');
	assert.equal(use.getAttribute('xml:lang'), 'en');

	use.setAttributeNS(XMLNS_NS, 'xmlns:xlink', XLINK_NS);
	assert.equal(use.getAttribute('xmlns:xlink'), XLINK_NS);

	use.setAttributeNS(null, 'data-count', 42);
	assert.equal(use.getAttribute('data-count'), '42');

	use.setAttributeNS('', 'data-empty', 'ok');
	assert.equal(use.getAttribute('data-empty'), 'ok');
});

test('setAttributeNS enforces InvalidCharacterError and NamespaceError rules', () => {
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	assert.throws(
		() => el.setAttributeNS(XLINK_NS, '', 'v'),
		(err) => err?.name === 'InvalidCharacterError',
	);
	assert.throws(
		() => el.setAttributeNS(XLINK_NS, '1bad', 'v'),
		(err) => err?.name === 'InvalidCharacterError',
	);
	assert.throws(
		() => el.setAttributeNS(XLINK_NS, 'bad name', 'v'),
		(err) => err?.name === 'InvalidCharacterError',
	);

	assert.throws(
		() => el.setAttributeNS(null, 'xlink:href', '#a'),
		(err) => err?.name === 'NamespaceError',
	);
	assert.throws(
		() => el.setAttributeNS('', 'xlink:href', '#a'),
		(err) => err?.name === 'NamespaceError',
	);
	assert.throws(
		() => el.setAttributeNS(XLINK_NS, 'xml:lang', 'en'),
		(err) => err?.name === 'NamespaceError',
	);
	assert.throws(
		() => el.setAttributeNS(XLINK_NS, 'xmlns:foo', XLINK_NS),
		(err) => err?.name === 'NamespaceError',
	);
	assert.throws(
		() => el.setAttributeNS(XMLNS_NS, 'foo', XLINK_NS),
		(err) => err?.name === 'NamespaceError',
	);
});
