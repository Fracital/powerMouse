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

test('detached element getElementsByClassName caches per version and invalidates on class and child mutations', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const det = doc.createElement('div');
	const a = doc.createElement('span');
	a.setAttribute('class', 'active');
	const b = doc.createElement('span');
	b.setAttribute('class', 'idle');
	det.appendChild(a);
	det.appendChild(b);

	const r1 = Array.from(det.getElementsByClassName('active'));
	assert.equal(r1.length, 1);
	assert.equal(r1[0], a);

	const r2 = Array.from(det.getElementsByClassName('active'));
	assert.equal(r2.length, 1);
	assert.equal(r2[0], a);

	// Class mutation invalidates detached cache.
	b.setAttribute('class', 'active');
	const r3 = Array.from(det.getElementsByClassName('active'));
	assert.equal(r3.length, 2);
	assert.equal(r3[1], b);

	// Child removal invalidates detached cache.
	det.removeChild(a);
	const r4 = Array.from(det.getElementsByClassName('active'));
	assert.equal(r4.length, 1);
	assert.equal(r4[0], b);
});
