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

test('detached element getElementsByTagName("*") caches per version and invalidates on append and remove', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const det = doc.createElement('div');
	const a = doc.createElement('span');
	const b = doc.createElement('p');
	det.appendChild(a);
	det.appendChild(b);

	const r1 = Array.from(det.getElementsByTagName('*'));
	assert.equal(r1.length, 2);
	assert.equal(r1[0], a);
	assert.equal(r1[1], b);

	const r2 = Array.from(det.getElementsByTagName('*'));
	assert.equal(r2.length, 2);
	assert.equal(r2[0], a);
	assert.equal(r2[1], b);

	const c = doc.createElement('em');
	det.appendChild(c);
	const r3 = Array.from(det.getElementsByTagName('*'));
	assert.equal(r3.length, 3);
	assert.equal(r3[2], c);

	det.removeChild(a);
	const r4 = Array.from(det.getElementsByTagName('*'));
	assert.equal(r4.length, 2);
	assert.equal(r4[0], b);
	assert.equal(r4[1], c);
});
