import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/vdom/VirtualDOM.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#select-fallback-w795`
);

test('removing selected option falls back to first non-disabled option in single select', () => {
	const doc = new VirtualDocument();
	const select = doc.createElement('select');
	const opt0 = doc.createElement('option');
	opt0.setAttribute('value', 'disabled-first');
	opt0.disabled = true;
	const opt1 = doc.createElement('option');
	opt1.setAttribute('value', 'one');
	const opt2 = doc.createElement('option');
	opt2.setAttribute('value', 'two');

	select.appendChild(opt0);
	select.appendChild(opt1);
	select.appendChild(opt2);

	select.selectedIndex = 2;
	assert.equal(select.selectedIndex, 2);
	assert.equal(select.value, 'two');

	select.removeChild(opt2);
	assert.equal(select.selectedIndex, 1);
	assert.equal(select.value, 'one');

	// Explicit -1 clears selection without falling back.
	select.selectedIndex = -1;
	assert.equal(select.selectedIndex, -1);
	assert.equal(select.value, '');

	// Multiple select does not auto-select after removing selected option.
	const multi = doc.createElement('select');
	multi.setAttribute('multiple', '');
	const m1 = doc.createElement('option');
	m1.setAttribute('value', 'a');
	const m2 = doc.createElement('option');
	m2.setAttribute('value', 'b');
	multi.appendChild(m1);
	multi.appendChild(m2);
	multi.selectedIndex = 1;
	multi.removeChild(m2);
	assert.equal(multi.selectedIndex, -1);
	assert.equal(multi.value, '');
});
