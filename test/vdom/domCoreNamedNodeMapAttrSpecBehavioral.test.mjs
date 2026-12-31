import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadDom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export {
					VirtualAttr,
					VirtualNamedNodeMap,
				} from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualNamedNodeMap and VirtualAttr support lookup, iteration, setNamedItem, removeNamedItem, and NotFoundError', async () => {
	const { VirtualDocument, VirtualAttr, VirtualNamedNodeMap } = await loadDom();
	const doc = new VirtualDocument('https://example.test/');
	const el = doc.createElement('div');
	el.setAttribute('id', 'hero');
	el.setAttribute('data-role', 'banner');

	const attrs = new VirtualNamedNodeMap(el);
	assert.equal(attrs.length, 2);

	// Case-insensitive getNamedItem.
	const idAttr = attrs.getNamedItem('ID');
	assert.ok(idAttr instanceof VirtualAttr);
	assert.equal(idAttr.name, 'id');
	assert.equal(idAttr.value, 'hero');
	assert.equal(idAttr.ownerElement, el);

	// item() in bounds and out-of-bounds returning null.
	assert.equal(attrs.item(0)?.name, 'id');
	assert.equal(attrs.item(1)?.name, 'data-role');
	assert.equal(attrs.item(99), null);
	assert.equal(attrs.item(-1), null);

	// Symbol.iterator yields VirtualAttr instances in order.
	const names = [...attrs].map((a) => `${a.name}=${a.value}`);
	assert.deepEqual(names, ['id=hero', 'data-role=banner']);

	// setNamedItem sets ownerElement and updates attribute on element.
	const custom = new VirtualAttr('title', 'Greeting', null);
	assert.equal(custom.ownerElement, null);
	const prev = attrs.setNamedItem(custom);
	assert.equal(prev, null);
	assert.equal(custom.ownerElement, el);
	assert.equal(el.getAttribute('title'), 'Greeting');
	assert.equal(attrs.length, 3);

	// Replacing an existing attribute returns the old VirtualAttr.
	const replacement = new VirtualAttr('title', 'Updated', null);
	const old = attrs.setNamedItem(replacement);
	assert.equal(old?.value, 'Greeting');
	assert.equal(el.getAttribute('title'), 'Updated');

	// removeNamedItem removes attribute and returns removed VirtualAttr.
	const removed = attrs.removeNamedItem('data-role');
	assert.equal(removed.name, 'data-role');
	assert.equal(removed.value, 'banner');
	assert.equal(el.getAttribute('data-role'), null);
	assert.equal(attrs.length, 2);

	// Removing missing attribute throws NotFoundError.
	assert.throws(
		() => attrs.removeNamedItem('missing'),
		(err) => err.name === 'NotFoundError',
	);
});
