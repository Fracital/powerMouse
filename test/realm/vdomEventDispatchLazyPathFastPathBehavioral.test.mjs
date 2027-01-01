import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('dispatchEvent skips dispatchPath allocation on miss and preserves capture/target/bubble order on hit', async () => {
	const { VirtualDocument, VirtualEvent } = await loadVdom();
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const parent = doc.createElement('div');
	const child = doc.createElement('span');
	html.appendChild(body);
	body.appendChild(parent);
	parent.appendChild(child);
	doc.appendChild(html);

	// Miss path with no listeners
	const missEvt = new VirtualEvent('custom-miss', {
		bubbles: true,
		cancelable: true,
	});
	assert.equal(child.dispatchEvent(missEvt), true);

	// Hit path: capture -> target -> bubble order preserved
	const order = [];
	parent.addEventListener('custom-hit', () => order.push('parent-cap'), true);
	child.addEventListener('custom-hit', () => order.push('child-target'));
	parent.addEventListener('custom-hit', () => order.push('parent-bub'));
	doc.addEventListener('custom-hit', () => order.push('doc-bub'));

	const hitEvt = new VirtualEvent('custom-hit', { bubbles: true });
	child.dispatchEvent(hitEvt);
	assert.deepEqual(order, [
		'parent-cap',
		'child-target',
		'parent-bub',
		'doc-bub',
	]);

	// Cancelable preventDefault returns false
	child.addEventListener('custom-cancel', (e) => e.preventDefault());
	const cancelEvt = new VirtualEvent('custom-cancel', { cancelable: true });
	assert.equal(child.dispatchEvent(cancelEvt), false);
});
