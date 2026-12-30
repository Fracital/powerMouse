import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMException,
					VirtualRange,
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

test('VirtualRange collapse, compareBoundaryPoints, and cloneRange work accurately', async () => {
	const { VirtualDocument, VirtualRange } = await loadModules();
	const doc = new VirtualDocument();
	const p = doc.createElement('p');
	const t = doc.createTextNode('abcdef');
	p.appendChild(t);
	doc.appendChild(p);

	const r1 = new VirtualRange(doc);
	r1.setStart(t, 1);
	r1.setEnd(t, 4);
	assert.equal(r1.toString(), 'bcd');

	const r2 = r1.cloneRange();
	assert.equal(r2.toString(), 'bcd');
	r2.collapse(true);
	assert.equal(r2.collapsed, true);
	assert.equal(r2.startOffset, 1);
	assert.equal(r1.collapsed, false);

	assert.equal(r1.compareBoundaryPoints(VirtualRange.START_TO_START, r2), 0);
	assert.ok(r1.compareBoundaryPoints(VirtualRange.START_TO_END, r2) > 0);
});
