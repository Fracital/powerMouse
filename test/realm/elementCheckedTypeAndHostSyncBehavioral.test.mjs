import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts VirtualElement checked, type, and _syncCheckedFromHost behavioral', () => {
	test('_syncCheckedFromHost bypasses own-property tracker and bumps style version on change', () => {
		const doc = new VirtualDocument();
		const cb = doc.createElement('input');
		let trackerHits = 0;
		Object.defineProperty(cb, 'checked', {
			configurable: true,
			get() {
				return this._liveChecked;
			},
			set() {
				trackerHits += 1;
			},
		});

		const v0 = cb._ownStyleVer;
		cb._syncCheckedFromHost(true);
		assert.equal(cb._liveChecked, true);
		assert.equal(cb._liveCheckedDirty, true);
		assert.equal(trackerHits, 0);
		assert.ok(cb._ownStyleVer > v0);

		const v1 = cb._ownStyleVer;
		cb._syncCheckedFromHost(true);
		assert.equal(cb._ownStyleVer, v1);
	});

	test('reflects checked, selected, disabled, hidden, readOnly, type defaults, name, and href', () => {
		const doc = new VirtualDocument({ url: 'https://example.test/dir/p.html' });
		const input = doc.createElement('input');
		const button = doc.createElement('button');
		const ta = doc.createElement('textarea');
		const sel = doc.createElement('select');
		const multi = doc.createElement('select');
		multi.setAttribute('multiple', '');
		const a = doc.createElement('a');
		const div = doc.createElement('div');

		assert.equal(input.type, 'text');
		assert.equal(button.type, 'submit');
		assert.equal(ta.type, 'textarea');
		assert.equal(sel.type, 'select-one');
		assert.equal(multi.type, 'select-multiple');
		assert.equal(div.type, '');

		input.setAttribute('checked', '');
		assert.equal(input.checked, true);
		input.checked = false;
		assert.equal(input.checked, false);

		input.disabled = true;
		input.hidden = true;
		input.readOnly = true;
		assert.equal(input.disabled, true);
		assert.equal(input.hidden, true);
		assert.equal(input.readOnly, true);
		input.disabled = false;
		input.hidden = false;
		input.readOnly = false;
		assert.equal(input.hasAttribute('disabled'), false);
		assert.equal(input.hasAttribute('hidden'), false);
		assert.equal(input.hasAttribute('readonly'), false);

		a.href = '../next';
		assert.equal(a.href, 'https://example.test/next');
		a.name = 'top';
		assert.equal(a.name, 'top');
	});
});
