import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMParser,
					VirtualXMLSerializer,
					VirtualNamedNodeMap,
					VirtualDOMException,
				} from './src/vdom/mdnDomCore.ts';
			`,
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

test('VirtualDOMParser parses text/html, image/svg+xml, application/xml, and rejects unsupported MIME', async () => {
	const { VirtualDOMParser } = await loadBundle();
	const parser = new VirtualDOMParser();

	// text/html
	const htmlDoc = parser.parseFromString(
		'<!doctype html><html><body><p id="p1" class="lead">Hello</p></body></html>',
		'text/html',
	);
	const p = htmlDoc.querySelector('#p1');
	assert.ok(p);
	assert.equal(p.getAttribute('class'), 'lead');
	assert.equal(p.textContent, 'Hello');

	// image/svg+xml preserves camelCase viewBox (note: older parseXMLDocument in
	// this worktree base does not set SVG defaultNs until synced with origin/master)
	const svgDoc = parser.parseFromString(
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><rect width="10" height="20"/></svg>',
		'image/svg+xml',
	);
	const svg = svgDoc.documentElement;
	assert.ok(svg);
	assert.equal(svg.localName, 'svg');
	assert.equal(svg.getAttribute('viewBox'), '0 0 100 50');

	// application/xml
	const xmlDoc = parser.parseFromString(
		'<root ver="2"><item id="a">one</item><!--note--></root>',
		'application/xml',
	);
	assert.equal(xmlDoc.documentElement?.localName, 'root');
	assert.equal(xmlDoc.documentElement?.getAttribute('ver'), '2');
	assert.equal(xmlDoc.documentElement?.textContent, 'one');

	// unsupported MIME type throws TypeError
	assert.throws(
		() => parser.parseFromString('{}', 'application/json'),
		(err) =>
			err instanceof TypeError && /unsupported MIME type/.test(err.message),
	);
});

test('VirtualXMLSerializer escapes text/attributes, self-closes empty elements, and preserves comments', async () => {
	const { VirtualDOMParser, VirtualXMLSerializer } = await loadBundle();
	const parser = new VirtualDOMParser();
	const serializer = new VirtualXMLSerializer();

	const xmlDoc = parser.parseFromString(
		'<root a="1&amp;2"><child/>&lt;ok&gt;<!--hi--></root>',
		'application/xml',
	);
	const out = serializer.serializeToString(xmlDoc.documentElement);
	assert.equal(out, '<root a="1&amp;2"><child/>&lt;ok&gt;<!--hi--></root>');

	const roundtrip = parser.parseFromString(out, 'application/xml');
	assert.equal(roundtrip.documentElement?.getAttribute('a'), '1&2');
	assert.equal(roundtrip.documentElement?.textContent, '<ok>');
});

test('VirtualNamedNodeMap supports length, item, getNamedItem, removeNamedItem, and NotFoundError', async () => {
	const { VirtualDOMParser, VirtualNamedNodeMap, VirtualDOMException } =
		await loadBundle();
	const parser = new VirtualDOMParser();
	const doc = parser.parseFromString(
		'<div id="box" data-role="card"></div>',
		'text/html',
	);
	const el = doc.querySelector('#box');
	assert.ok(el);

	const map = new VirtualNamedNodeMap(el);
	assert.equal(map.length, 2);
	assert.equal(map.item(0)?.name, 'id');
	assert.equal(map.item(0)?.value, 'box');
	assert.equal(map.item(1)?.name, 'data-role');
	assert.equal(map.item(1)?.value, 'card');
	assert.equal(map.item(-1), null);
	assert.equal(map.item(2), null);
	assert.equal(map[0]?.value, 'box');

	const found = map.getNamedItem('DATA-ROLE');
	assert.ok(found);
	assert.equal(found.value, 'card');
	assert.equal(found.ownerElement, el);
	assert.equal(map.getNamedItem('missing'), null);

	const removed = map.removeNamedItem('data-role');
	assert.equal(removed.value, 'card');
	assert.equal(removed.ownerElement, null);
	assert.equal(map.length, 1);
	assert.equal(el.hasAttribute('data-role'), false);

	assert.throws(
		() => map.removeNamedItem('missing'),
		(err) => err instanceof VirtualDOMException && err.name === 'NotFoundError',
	);
});
