import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDOMParser, VirtualXMLSerializer } from './src/vdom/mdnDomCore.ts';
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

test('VirtualDOMParser and VirtualXMLSerializer round-trip HTML fragments safely', async () => {
	const { VirtualDOMParser, VirtualXMLSerializer } = await loadModules();
	const parser = new VirtualDOMParser();
	const doc = parser.parseFromString(
		'<div id="main"><span>hello &amp; world</span></div>',
		'text/html',
	);
	const el = doc.getElementById('main');
	assert.ok(el);
	assert.equal(el.textContent, 'hello & world');

	const ser = new VirtualXMLSerializer();
	const out = ser.serializeToString(el);
	assert.ok(out.includes('id="main"'));
	assert.ok(out.includes('hello &amp; world'));
});
