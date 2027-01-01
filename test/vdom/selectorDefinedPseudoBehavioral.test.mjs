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

test(':defined matches standard elements and defined custom elements', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');
	const unknownEl = doc.createElement('my-widget');
	const definedEl = doc.createElement('defined-widget');
	doc._windowObject = {
		customElements: {
			get: (name) => (name === 'defined-widget' ? class {} : undefined),
		},
	};

	assert.equal(div.matches(':defined'), true);
	assert.equal(unknownEl.matches(':defined'), false);
	assert.equal(definedEl.matches(':defined'), true);

	unknownEl._customElementState = 'defined';
	assert.equal(unknownEl.matches(':defined'), true);
});
