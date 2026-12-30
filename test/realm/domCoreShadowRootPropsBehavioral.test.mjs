import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualShadowRoot } from './src/vdom/mdnDomCore.ts';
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

test('VirtualShadowRoot supports innerHTML parsing, adoptedStyleSheets, and host reference', async () => {
	const { VirtualDocument, VirtualShadowRoot } = await loadModules();
	const doc = new VirtualDocument();
	const host = doc.createElement('div');
	const sr = new VirtualShadowRoot(host, { mode: 'open' });

	assert.equal(sr.host, host);
	assert.equal(sr.mode, 'open');
	sr.innerHTML = '<p class="msg">hi</p>';
	assert.equal(sr.querySelector('.msg')?.textContent, 'hi');
	assert.equal(Array.isArray(sr.adoptedStyleSheets), true);
	sr.adoptedStyleSheets = [];
	assert.equal(sr.adoptedStyleSheets.length, 0);
});
