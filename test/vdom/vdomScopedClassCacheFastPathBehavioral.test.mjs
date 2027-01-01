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

test('element-scoped getElementsByClassName caches results per version and invalidates on class/DOM mutations', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const body = doc.createElement('body');
	const main = doc.createElement('main');
	const aside = doc.createElement('aside');
	body.appendChild(main);
	body.appendChild(aside);
	doc.appendChild(body);

	const a = doc.createElement('div');
	a.setAttribute('class', 'card featured');
	const b = doc.createElement('div');
	b.setAttribute('class', 'card');
	const out = doc.createElement('div');
	out.setAttribute('class', 'card featured');
	main.appendChild(a);
	main.appendChild(b);
	aside.appendChild(out);

	const r1 = Array.from(main.getElementsByClassName('card featured'));
	assert.equal(r1.length, 1);
	assert.equal(r1[0], a);

	const r2 = Array.from(main.getElementsByClassName('card  featured'));
	assert.equal(r2.length, 1);
	assert.equal(r2[0], a);

	b.setAttribute('class', 'card featured');
	const r3 = Array.from(main.getElementsByClassName('card featured'));
	assert.equal(r3.length, 2);
	assert.equal(r3[1], b);

	main.removeChild(a);
	const r4 = Array.from(main.getElementsByClassName('card featured'));
	assert.equal(r4.length, 1);
	assert.equal(r4[0], b);
});
