import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test(':focus-visible matches focused text inputs, textarea, and contenteditable', () => {
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const inp = doc.createElement('input');
	const chk = doc.createElement('input');
	chk.setAttribute('type', 'checkbox');
	const ta = doc.createElement('textarea');
	const ce = doc.createElement('div');
	ce.setAttribute('contenteditable', 'true');
	const btn = doc.createElement('button');
	root.appendChild(inp);
	root.appendChild(chk);
	root.appendChild(ta);
	root.appendChild(ce);
	root.appendChild(btn);
	doc.appendChild(root);

	assert.equal(inp.matches(':focus-visible'), false);

	inp.focus();
	assert.equal(inp.matches(':focus'), true);
	assert.equal(inp.matches(':focus-visible'), true);

	chk.focus();
	assert.equal(chk.matches(':focus'), true);
	assert.equal(chk.matches(':focus-visible'), false);

	ta.focus();
	assert.equal(ta.matches(':focus-visible'), true);

	ce.focus();
	assert.equal(ce.matches(':focus-visible'), true);

	btn.focus();
	assert.equal(btn.matches(':focus'), true);
	assert.equal(btn.matches(':focus-visible'), false);
});
