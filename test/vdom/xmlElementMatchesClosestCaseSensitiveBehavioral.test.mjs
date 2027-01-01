import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualDOMParser } from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('Element.matches and closest respect XML tag case sensitivity', async () => {
	const { VirtualDOMParser } = await loadModules();
	const parser = new VirtualDOMParser();
	const xdoc = parser.parseFromString(
		'<Root><Item/></Root>',
		'application/xml',
	);
	const root = xdoc.documentElement;
	const item = root.firstChild;

	assert.equal(item.matches('Item'), true);
	assert.equal(item.matches('item'), false);
	assert.equal(item.matches('ITEM'), false);
	assert.equal(item.closest('Root'), root);
	assert.equal(item.closest('root'), null);
	assert.equal(item.closest('ROOT'), null);
	assert.equal(item.matches('Root > Item'), true);
	assert.equal(item.matches('root > item'), false);

	// HTML documents remain ASCII case-insensitive.
	const hdoc = parser.parseFromString('<div><span></span></div>', 'text/html');
	const span = hdoc.querySelector('span');
	assert.equal(span.matches('SPAN'), true);
	assert.equal(span.closest('DIV'), hdoc.querySelector('div'));
});
