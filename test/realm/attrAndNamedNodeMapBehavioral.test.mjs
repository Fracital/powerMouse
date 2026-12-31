import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualAttr,
				VirtualNamedNodeMap,
				VirtualDOMParser,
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

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualAttr, VirtualNamedNodeMap, VirtualDOMParser } = mod;

describe('src/vdom/mdnDomCore.ts VirtualAttr and VirtualNamedNodeMap behavioral', () => {
	test('VirtualAttr splits prefix/localName and syncs value/nodeValue/textContent with ownerElement', () => {
		const detached = new VirtualAttr(
			'xlink:href',
			'#a',
			null,
			'http://www.w3.org/1999/xlink',
		);
		assert.equal(detached.nodeType, 2);
		assert.equal(detached.prefix, 'xlink');
		assert.equal(detached.localName, 'href');
		assert.equal(detached.namespaceURI, 'http://www.w3.org/1999/xlink');
		assert.equal(detached.value, '#a');
		detached.nodeValue = '#b';
		assert.equal(detached.textContent, '#b');

		const doc = new VirtualDOMParser().parseFromString(
			'<div data-k="1"/>',
			'text/xml',
		);
		const el = doc.documentElement;
		const attr = new VirtualAttr('data-k', '1', el);
		attr.textContent = '2';
		assert.equal(el.getAttribute('data-k'), '2');
		el.setAttribute('data-k', '3');
		assert.equal(attr.value, '3');
	});

	test('VirtualNamedNodeMap supports Proxy traps, setNamedItem, getNamedItem, and removeNamedItem', () => {
		const doc = new VirtualDOMParser().parseFromString(
			'<div id="d1" class="c1"/>',
			'text/xml',
		);
		const map = new VirtualNamedNodeMap(doc.documentElement);

		assert.equal(map.length, 2);
		assert.equal(map.getNamedItem('id').value, 'd1');
		assert.equal(map.id.value, 'd1');
		assert.equal('class' in map, true);
		assert.equal(0 in map, true);
		assert.equal(2 in map, false);
		assert.deepEqual(Object.keys(map), ['0', '1']);

		map.setNamedItem(new VirtualAttr('title', 'hello'));
		assert.equal(map.length, 3);
		assert.equal(map.title.value, 'hello');
		assert.equal(doc.documentElement.getAttribute('title'), 'hello');

		const removed = map.removeNamedItem('class');
		assert.equal(removed.name, 'class');
		assert.equal(map.length, 2);
		assert.equal(doc.documentElement.getAttribute('class'), null);
	});
});
