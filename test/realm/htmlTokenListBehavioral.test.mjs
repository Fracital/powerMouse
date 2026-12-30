import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualAttributeTokenList,
					SANDBOX_TOKENS,
				} from './src/vdom/mdnHtmlElements.ts';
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

test('VirtualAttributeTokenList supports add, remove, toggle, replace, and supports', async () => {
	const { VirtualDocument, VirtualAttributeTokenList, SANDBOX_TOKENS } =
		await loadModules();
	const doc = new VirtualDocument();
	const el = doc.createElement('iframe');
	const list = new VirtualAttributeTokenList(el, 'sandbox', SANDBOX_TOKENS);

	list.add('allow-scripts', 'allow-forms');
	assert.equal(list.contains('allow-scripts'), true);
	assert.equal(list.supports('allow-scripts'), true);
	assert.equal(list.supports('bogus-token'), false);
	assert.equal(list.toggle('allow-forms'), false);
	assert.equal(list.replace('allow-scripts', 'allow-modals'), true);
	assert.equal(list.value, 'allow-modals');
	list.remove('allow-modals');
	assert.equal(list.length, 0);
});
