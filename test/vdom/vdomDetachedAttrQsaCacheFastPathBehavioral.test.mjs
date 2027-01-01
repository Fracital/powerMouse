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

test('detached attr query cache stays coherent across set/removeAttribute and child mutations', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const det = doc.createElement('section');
	const a = doc.createElement('div');
	a.setAttribute('data-k', '0');
	const b = doc.createElement('span');
	b.setAttribute('data-k', '1');
	const c = doc.createElement('span');
	c.setAttribute('data-k', '0');
	det.appendChild(a);
	det.appendChild(b);
	det.appendChild(c);

	assert.equal(det.querySelector('[data-k="0"]'), a);
	assert.equal(det.querySelector('span[data-k="0"]'), c);
	const all0 = det.querySelectorAll('[data-k="0"]');
	assert.equal(all0.length, 2);
	assert.equal(all0[0], a);
	assert.equal(all0[1], c);

	// Unrelated attribute mutation must not break results.
	b.setAttribute('data-other', 'x');
	assert.equal(det.querySelectorAll('[data-k="0"]').length, 2);

	// Mutating queried attribute invalidates detached cache.
	b.setAttribute('data-k', '0');
	const updated = det.querySelectorAll('[data-k="0"]');
	assert.equal(updated.length, 3);
	assert.equal(updated[1], b);

	a.removeAttribute('data-k');
	assert.equal(det.querySelector('[data-k="0"]'), b);
	assert.equal(det.querySelectorAll('[data-k="0"]').length, 2);

	// Detached child mutation invalidates detached cache.
	const d = doc.createElement('div');
	d.setAttribute('data-k', '0');
	det.insertBefore(d, b);
	assert.equal(det.querySelector('[data-k="0"]'), d);
	assert.equal(det.querySelectorAll('[data-k="0"]').length, 3);

	det.removeChild(d);
	assert.equal(det.querySelector('[data-k="0"]'), b);
	assert.equal(det.querySelectorAll('[data-k="0"]').length, 2);
});
