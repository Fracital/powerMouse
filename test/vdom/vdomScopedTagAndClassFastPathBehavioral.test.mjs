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

test('element-scoped getElementsByTagName caches results per version and invalidates on DOM mutation', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const body = doc.createElement('body');
	const main = doc.createElement('main');
	const aside = doc.createElement('aside');
	body.appendChild(main);
	body.appendChild(aside);
	doc.appendChild(body);

	const h1 = doc.createElement('h2');
	const h2 = doc.createElement('h2');
	const out = doc.createElement('h2');
	main.appendChild(h1);
	main.appendChild(h2);
	aside.appendChild(out);

	const r1 = Array.from(main.getElementsByTagName('h2'));
	assert.equal(r1.length, 2);
	assert.equal(r1[0], h1);
	assert.equal(r1[1], h2);

	const r2 = Array.from(main.getElementsByTagName('H2'));
	assert.equal(r2.length, 2);
	assert.equal(r2[0], h1);
	assert.equal(r2[1], h2);

	const h3 = doc.createElement('h2');
	main.appendChild(h3);
	const r3 = Array.from(main.getElementsByTagName('h2'));
	assert.equal(r3.length, 3);
	assert.equal(r3[2], h3);

	main.removeChild(h1);
	const r4 = Array.from(main.getElementsByTagName('h2'));
	assert.equal(r4.length, 2);
	assert.equal(r4[0], h2);
	assert.equal(r4[1], h3);
});
