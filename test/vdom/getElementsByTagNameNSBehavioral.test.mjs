import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('getElementsByTagNameNS works on VirtualDocument and VirtualElement with wildcards', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const SVG_NS = 'http://www.w3.org/2000/svg';
	const CUSTOM_NS = 'urn:example:ns';
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const svg = doc.createElementNS(SVG_NS, 'svg');
	const path = doc.createElementNS(SVG_NS, 'path');
	const item = doc.createElementNS(CUSTOM_NS, 'ex:item');
	const plain = doc.createElementNS(null, 'item');

	svg.appendChild(path);
	root.appendChild(svg);
	root.appendChild(item);
	root.appendChild(plain);
	doc.appendChild(root);

	assert.deepEqual([...doc.getElementsByTagNameNS(SVG_NS, 'path')], [path]);
	assert.deepEqual([...doc.getElementsByTagNameNS(SVG_NS, '*')], [svg, path]);
	assert.deepEqual([...doc.getElementsByTagNameNS('*', 'item')], [item, plain]);
	assert.deepEqual([...doc.getElementsByTagNameNS('', 'item')], [plain]);
	assert.deepEqual([...doc.getElementsByTagNameNS(null, 'item')], [plain]);
	assert.deepEqual(
		[...root.getElementsByTagNameNS('*', '*')],
		[svg, path, item, plain],
	);
	assert.deepEqual([...svg.getElementsByTagNameNS(SVG_NS, 'path')], [path]);
	assert.equal(doc.getElementsByTagNameNS(SVG_NS, 'PATH').length, 0);
});
