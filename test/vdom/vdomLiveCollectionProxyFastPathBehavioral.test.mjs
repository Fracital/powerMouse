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

test('live HTMLCollection supports indexed access, length, item, namedItem, iteration, and live updates', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const live = main.getElementsByTagName('span');
	assert.equal(live.length, 0);
	assert.equal(live[0], undefined);

	const a = doc.createElement('span');
	a.setAttribute('id', 'first');
	const b = doc.createElement('span');
	b.setAttribute('name', 'second');
	main.appendChild(a);
	main.appendChild(b);

	assert.equal(live.length, 2);
	assert.equal(live[0], a);
	assert.equal(live[1], b);
	assert.equal(live[2], undefined);
	assert.equal(live.item(1), b);
	assert.equal(live.item(5), null);
	assert.equal(live.namedItem('first'), a);
	assert.equal(live.namedItem('second'), b);
	assert.equal(live.namedItem('missing'), null);

	const arr = Array.from(live);
	assert.equal(arr.length, 2);
	assert.equal(arr[0], a);
	assert.equal(arr[1], b);

	main.removeChild(a);
	assert.equal(live.length, 1);
	assert.equal(live[0], b);
});
