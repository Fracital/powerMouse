import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMException,
					VirtualNamedNodeMap,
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
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualNamedNodeMap supports getNamedItem, setNamedItem, removeNamedItem, and item', async () => {
	const { VirtualDocument, VirtualNamedNodeMap } = await loadModules();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');
	el.setAttribute('id', 'root');
	el.setAttribute('data-role', 'panel');

	const map = new VirtualNamedNodeMap(el);
	assert.equal(map.length, 2);
	assert.equal(map.getNamedItem('id')?.value, 'root');
	assert.equal(map.item(0)?.name, 'id');
	assert.equal(map.item(9), null);
	assert.equal(map.getNamedItem('missing'), null);

	map.removeNamedItem('id');
	assert.equal(map.length, 1);
	assert.equal(el.hasAttribute('id'), false);
	assert.throws(() => map.removeNamedItem('missing'), {
		name: 'NotFoundError',
	});
});
