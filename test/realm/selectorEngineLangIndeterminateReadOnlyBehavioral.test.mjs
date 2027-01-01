import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadVdom() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1026-beh-'));
	const out = path.join(dir, 'VirtualDOM.mjs');
	await build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return { dir, mod };
}

test('SelectorEngine supports :lang(), :indeterminate, :read-only, and :read-write', async () => {
	const { dir, mod } = await loadVdom();
	try {
		const doc = new mod.VirtualDocument();
		const root = doc.createElement('div');
		doc.appendChild(root);

		root.innerHTML = [
			'<section id="s-en" lang="en-US"><p id="p-en">hi</p><p id="p-fr" lang="fr">bonjour</p></section>',
			'<p id="p-eng" lang="eng">nope</p>',
			'<p id="p-none">none</p>',
			'<progress id="prog-ind"></progress>',
			'<progress id="prog-det" value="5" max="10"></progress>',
			'<input id="cb" type="checkbox">',
			'<form id="f"><input id="r1" type="radio" name="grp"><input id="r2" type="radio" name="grp"></form>',
			'<input id="txt" type="text">',
			'<input id="txt-ro" type="text" readonly>',
			'<input id="txt-dis" type="text" disabled>',
			'<input id="btn" type="button">',
			'<textarea id="ta"></textarea>',
			'<div id="ce" contenteditable="true"><span id="ce-child">x</span><span id="ce-off" contenteditable="false">y</span></div>',
		].join('');

		// :lang()
		assert.equal(root.querySelector('#p-en').matches(':lang(en)'), true);
		assert.equal(root.querySelector('#p-en').matches(':lang(EN-us)'), true);
		assert.equal(root.querySelector('#p-fr').matches(':lang(en)'), false);
		assert.equal(root.querySelector('#p-fr').matches(':lang(de, fr)'), true);
		assert.equal(root.querySelector('#p-eng').matches(':lang(en)'), false);
		assert.equal(root.querySelector('#p-none').matches(':lang(en)'), false);

		// :indeterminate
		assert.equal(
			root.querySelector('#prog-ind').matches(':indeterminate'),
			true,
		);
		assert.equal(
			root.querySelector('#prog-det').matches(':indeterminate'),
			false,
		);
		const cb = root.querySelector('#cb');
		assert.equal(cb.matches(':indeterminate'), false);
		cb.indeterminate = true;
		assert.equal(cb.matches(':indeterminate'), true);

		const r1 = root.querySelector('#r1');
		const r2 = root.querySelector('#r2');
		assert.equal(r1.matches(':indeterminate'), true);
		assert.equal(r2.matches(':indeterminate'), true);
		r1.checked = true;
		assert.equal(r1.matches(':indeterminate'), false);
		assert.equal(r2.matches(':indeterminate'), false);

		// :read-write / :read-only
		assert.equal(root.querySelector('#txt').matches(':read-write'), true);
		assert.equal(root.querySelector('#txt').matches(':read-only'), false);
		assert.equal(root.querySelector('#txt-ro').matches(':read-only'), true);
		assert.equal(root.querySelector('#txt-ro').matches(':read-write'), false);
		assert.equal(root.querySelector('#txt-dis').matches(':read-only'), true);
		assert.equal(root.querySelector('#btn').matches(':read-only'), true);
		assert.equal(root.querySelector('#ta').matches(':read-write'), true);
		assert.equal(root.querySelector('#ce').matches(':read-write'), true);
		assert.equal(root.querySelector('#ce-child').matches(':read-write'), true);
		assert.equal(root.querySelector('#ce-off').matches(':read-only'), true);
		assert.equal(root.querySelector('#p-none').matches(':read-only'), true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
