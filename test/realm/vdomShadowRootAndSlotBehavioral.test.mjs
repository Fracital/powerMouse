import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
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

test('attachShadow supports open/closed mode, prevents double-attach, and isolates queries', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();

	const openHost = doc.createElement('div');
	const srOpen = openHost.attachShadow({ mode: 'open' });
	assert.equal(openHost.shadowRoot, srOpen);
	assert.equal(srOpen.mode, 'open');
	assert.equal(srOpen.host, openHost);

	const inner = doc.createElement('span');
	inner.className = 'shadow-only';
	srOpen.appendChild(inner);
	assert.equal(openHost.querySelector('.shadow-only'), null);
	assert.equal(srOpen.querySelector('.shadow-only'), inner);

	assert.throws(() => openHost.attachShadow({ mode: 'open' }), {
		name: 'NotSupportedError',
	});

	const closedHost = doc.createElement('div');
	const srClosed = closedHost.attachShadow({ mode: 'closed' });
	assert.equal(closedHost.shadowRoot, null);
	assert.equal(srClosed.mode, 'closed');

	const slot = createHtmlElementForTag(doc, 'slot');
	const fb = doc.createElement('em');
	slot.appendChild(fb);
	srOpen.appendChild(slot);
	assert.deepEqual(slot.assignedNodes({ flatten: true }), [fb]);
});
