import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('removing an open popover from the document closes it per HTML 6.12', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('html');
	doc.appendChild(root);

	const pop = doc.createElement('div');
	pop.setAttribute('popover', 'auto');
	root.appendChild(pop);
	pop.showPopover();
	assert.equal(pop.matches(':popover-open'), true);

	root.removeChild(pop);
	assert.equal(pop._popoverOpen, false);
	assert.equal(pop.matches(':popover-open'), false);
});
