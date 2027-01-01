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

test('detached querySelectorAll reuses class, tag, and wildcard caches and invalidates on mutation', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const det = doc.createElement('div');
	const a = doc.createElement('span');
	a.setAttribute('class', 'active');
	const b = doc.createElement('p');
	b.setAttribute('class', 'idle');
	det.appendChild(a);
	det.appendChild(b);

	assert.equal(det.querySelectorAll('.active').length, 1);
	assert.equal(det.querySelectorAll('.active')[0], a);
	assert.equal(det.querySelectorAll('span').length, 1);
	assert.equal(det.querySelectorAll('span')[0], a);
	assert.equal(det.querySelectorAll('*').length, 2);

	// Mutations invalidate detached caches.
	b.setAttribute('class', 'active');
	assert.equal(det.querySelectorAll('.active').length, 2);
	const c = doc.createElement('span');
	det.appendChild(c);
	assert.equal(det.querySelectorAll('span').length, 2);
	assert.equal(det.querySelectorAll('*').length, 3);
	det.removeChild(a);
	assert.equal(det.querySelectorAll('.active').length, 1);
	assert.equal(det.querySelectorAll('span').length, 1);
	assert.equal(det.querySelectorAll('*').length, 2);
});
