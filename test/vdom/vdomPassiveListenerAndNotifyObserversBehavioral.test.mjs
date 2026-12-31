import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument, VirtualEvent, VirtualMutationObserver } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('passive listeners ignore preventDefault and notifyObservers handles single and multiple observers', async () => {
	const { VirtualDocument, VirtualEvent, VirtualMutationObserver } =
		await loadVirtualDOM();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	// Passive listener cannot prevent default; non-passive listener still can.
	el.addEventListener('wheel', (e) => e.preventDefault(), { passive: true });
	const passiveEv = new VirtualEvent('wheel', { cancelable: true });
	assert.equal(el.dispatchEvent(passiveEv), true);
	assert.equal(passiveEv.defaultPrevented, false);

	el.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });
	const activeEv = new VirtualEvent('wheel', { cancelable: true });
	assert.equal(el.dispatchEvent(activeEv), false);
	assert.equal(activeEv.defaultPrevented, true);

	// Single observer fast path and upgrade to Map on second observer.
	const obs1 = new VirtualMutationObserver(() => {});
	const obs2 = new VirtualMutationObserver(() => {});
	obs1.observe(el, { attributes: true, attributeOldValue: false });
	el.setAttribute('data-a', '1');
	const single = obs1.takeRecords();
	assert.equal(single.length, 1);
	assert.equal(single[0].oldValue, null);
	assert.equal(single[0].addedNodes.length, 0);
	assert.equal(single[0].removedNodes.length, 0);

	obs2.observe(el, { attributes: true, attributeOldValue: true });
	el.setAttribute('data-a', '2');
	const r1 = obs1.takeRecords();
	const r2 = obs2.takeRecords();
	assert.equal(r1.length, 1);
	assert.equal(r1[0].oldValue, null);
	assert.equal(r2.length, 1);
	assert.equal(r2[0].oldValue, '1');
});
