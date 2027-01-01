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

test('detached element getElementsByTagName caches per version and invalidates on append, remove, and replace', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const det = doc.createElement('div');
	const a = doc.createElement('span');
	const b = doc.createElement('p');
	det.appendChild(a);
	det.appendChild(b);

	const r1 = Array.from(det.getElementsByTagName('span'));
	assert.equal(r1.length, 1);
	assert.equal(r1[0], a);

	const r2 = Array.from(det.getElementsByTagName('SPAN'));
	assert.equal(r2.length, 1);
	assert.equal(r2[0], a);

	// Append invalidates detached tag cache.
	const c = doc.createElement('span');
	det.appendChild(c);
	const r3 = Array.from(det.getElementsByTagName('span'));
	assert.equal(r3.length, 2);
	assert.equal(r3[1], c);

	// Replace invalidates detached tag cache.
	const d = doc.createElement('span');
	det.replaceChild(d, b);
	const r4 = Array.from(det.getElementsByTagName('span'));
	assert.equal(r4.length, 3);
	assert.equal(r4[0], a);
	assert.equal(r4[1], d);
	assert.equal(r4[2], c);

	// Remove invalidates detached tag cache.
	det.removeChild(a);
	const r5 = Array.from(det.getElementsByTagName('span'));
	assert.equal(r5.length, 2);
	assert.equal(r5[0], d);
	assert.equal(r5[1], c);
});
