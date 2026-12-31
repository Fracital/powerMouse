import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualAttr,
				VirtualDOMException,
				VirtualNamedNodeMap,
				VirtualNodeFilter,
				VirtualTreeWalker,
			} from './src/vdom/mdnDomCore.ts';
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

const {
	VirtualAttr,
	VirtualDOMException,
	VirtualDocument,
	VirtualNamedNodeMap,
	VirtualNodeFilter,
	VirtualTreeWalker,
} = mod;

describe('src/vdom/mdnDomCore.ts VirtualDOMException, VirtualNamedNodeMap, and VirtualTreeWalker behavioral', () => {
	test('VirtualDOMException sets name, message, and legacy numeric code', () => {
		const notFound = new VirtualDOMException('missing', 'NotFoundError');
		assert.ok(notFound instanceof Error);
		assert.equal(notFound.name, 'NotFoundError');
		assert.equal(notFound.message, 'missing');
		assert.equal(notFound.code, 8);

		const invalidState = new VirtualDOMException('busy', 'InvalidStateError');
		assert.equal(invalidState.name, 'InvalidStateError');
		assert.equal(invalidState.code, 11);
	});

	test('VirtualNamedNodeMap supports CRUD, iteration, and namespaced lookups', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		const map = new VirtualNamedNodeMap(el);

		const idAttr = new VirtualAttr('id', 'main', el);
		map.setNamedItem(idAttr);
		assert.equal(map.length, 1);
		assert.equal(map.getNamedItem('id').value, 'main');
		assert.equal(map.item(0).name, 'id');
		assert.equal(map.item(1), null);

		const nsAttr = new VirtualAttr(
			'xlink:href',
			'#top',
			el,
			'http://www.w3.org/1999/xlink',
		);
		map.setNamedItemNS(nsAttr);
		assert.equal(map.length, 2);
		assert.equal(
			map.getNamedItemNS('http://www.w3.org/1999/xlink', 'href').value,
			'#top',
		);
		assert.deepEqual(
			Array.from(map).map((a) => a.name),
			['id', 'xlink:href'],
		);

		assert.equal(map.removeNamedItem('id').value, 'main');
		assert.equal(map.getNamedItem('id'), null);
		assert.equal(
			map.removeNamedItemNS('http://www.w3.org/1999/xlink', 'href').value,
			'#top',
		);
		assert.equal(map.length, 0);
	});

	test('VirtualTreeWalker filters elements, handles SKIP/REJECT, and guards re-entrancy', () => {
		const doc = new VirtualDocument();
		const root = doc.createElement('div');
		const skip = doc.createElement('section');
		const inner = doc.createElement('span');
		const reject = doc.createElement('aside');
		const hidden = doc.createElement('p');
		const text = doc.createTextNode('hello');

		skip.appendChild(inner);
		reject.appendChild(hidden);
		root.appendChild(text);
		root.appendChild(skip);
		root.appendChild(reject);

		const walker = new VirtualTreeWalker(root, VirtualNodeFilter.SHOW_ELEMENT, {
			acceptNode(node) {
				if (node.tagName === 'SECTION') return VirtualNodeFilter.FILTER_SKIP;
				if (node.tagName === 'ASIDE') return VirtualNodeFilter.FILTER_REJECT;
				return VirtualNodeFilter.FILTER_ACCEPT;
			},
		});

		assert.equal(walker.firstChild(), inner);
		assert.equal(walker.parentNode(), null);
		assert.equal(walker.nextNode(), null);

		const reentrant = new VirtualTreeWalker(
			root,
			VirtualNodeFilter.SHOW_ELEMENT,
			() => {
				return reentrant.nextNode()
					? VirtualNodeFilter.FILTER_ACCEPT
					: VirtualNodeFilter.FILTER_SKIP;
			},
		);
		assert.throws(() => reentrant.nextNode(), {
			name: 'InvalidStateError',
		});
	});
});
