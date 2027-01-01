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

test('hidePopover() throws InvalidStateError on a closed popover', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const pop = doc.createElement('div');
	pop.setAttribute('popover', 'auto');
	doc.appendChild(pop);

	assert.throws(
		() => pop.hidePopover(),
		(err) => err?.name === 'InvalidStateError',
	);

	// togglePopover(false) on a closed popover does not throw.
	assert.equal(pop.togglePopover(false), false);

	pop.showPopover();
	assert.doesNotThrow(() => pop.hidePopover());
	assert.throws(
		() => pop.hidePopover(),
		(err) => err?.name === 'InvalidStateError',
	);
});
