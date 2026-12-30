import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMException,
					VirtualNodeList,
					VirtualHTMLCollection,
					VirtualAttr,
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
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualDOMException, VirtualNodeList, VirtualHTMLCollection, and VirtualAttr behave accurately', async () => {
	const {
		VirtualDOMException,
		VirtualNodeList,
		VirtualHTMLCollection,
		VirtualAttr,
	} = await loadModules();

	const ex = new VirtualDOMException('bad state', 'InvalidStateError');
	assert.equal(ex.name, 'InvalidStateError');
	assert.equal(ex.message, 'bad state');
	assert.equal(ex.code, 11);

	const nl = new VirtualNodeList(['a', 'b']);
	assert.equal(nl.length, 2);
	assert.equal(nl.item(0), 'a');
	assert.equal(nl.item(5), null);
	assert.deepEqual(Array.from(nl), ['a', 'b']);

	const col = new VirtualHTMLCollection([
		{
			id: 'x',
			getAttribute: (k) => (k === 'id' ? 'x' : k === 'name' ? 'y' : null),
		},
	]);
	assert.equal(col.length, 1);
	assert.equal(col.item(0).id, 'x');
	assert.equal(col.namedItem('x').id, 'x');
	assert.equal(col.namedItem('missing'), null);

	const attr = new VirtualAttr('data-k', 'v1');
	assert.equal(attr.name, 'data-k');
	assert.equal(attr.value, 'v1');
	attr.value = 'v2';
	assert.equal(attr.value, 'v2');
});
