import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualDOMRect, VirtualDOMRectReadOnly } from './src/vdom/mdnDomCore.ts';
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

test('VirtualDOMRect and VirtualDOMRectReadOnly compute edges accurately for negative dimensions', async () => {
	const { VirtualDOMRect, VirtualDOMRectReadOnly } = await loadModules();
	const ro = new VirtualDOMRectReadOnly(10, 20, -30, -40);
	assert.equal(ro.top, -20);
	assert.equal(ro.bottom, 20);
	assert.equal(ro.left, -20);
	assert.equal(ro.right, 10);

	const r = VirtualDOMRect.fromRect({ x: 5, y: 10, width: 100, height: 50 });
	assert.deepEqual(r.toJSON(), {
		x: 5,
		y: 10,
		width: 100,
		height: 50,
		top: 10,
		right: 105,
		bottom: 60,
		left: 5,
	});
});

test('VirtualElement insertAdjacentElement and insertAdjacentHTML handle all four positions', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const parent = doc.createElement('div');
	const target = doc.createElement('p');
	parent.appendChild(target);

	const before = doc.createElement('b');
	const after = doc.createElement('i');
	target.insertAdjacentElement('beforebegin', before);
	target.insertAdjacentElement('afterend', after);
	target.insertAdjacentHTML('afterbegin', '<span>start</span>');
	target.insertAdjacentHTML('beforeend', '<em>end</em>');

	assert.deepEqual(
		Array.from(parent.children, (n) => n.localName),
		['b', 'p', 'i'],
	);
	assert.deepEqual(
		Array.from(target.children, (n) => n.localName),
		['span', 'em'],
	);
	assert.throws(() => target.insertAdjacentElement('invalid', before), {
		name: 'SyntaxError',
	});
});
