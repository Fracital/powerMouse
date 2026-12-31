import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDOMParser,
				VirtualShadowRoot,
			} from './src/vdom/mdnDomCore.ts';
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

const { VirtualDOMParser, VirtualShadowRoot } = mod;

describe('src/vdom/mdnDomCore.ts VirtualShadowRoot behavioral', () => {
	test('validates mode and initializes options accurately', () => {
		const doc = new VirtualDOMParser().parseFromString('<div/>', 'text/xml');
		const host = doc.documentElement;

		assert.throws(
			() => new VirtualShadowRoot(host, { mode: 'bad' }),
			TypeError,
		);

		const sr = new VirtualShadowRoot(host, {
			mode: 'open',
			delegatesFocus: true,
			slotAssignment: 'manual',
			clonable: true,
			serializable: true,
		});
		assert.equal(sr.host, host);
		assert.equal(sr.mode, 'open');
		assert.equal(sr.delegatesFocus, true);
		assert.equal(sr.slotAssignment, 'manual');
		assert.equal(sr.clonable, true);
		assert.equal(sr.serializable, true);
	});

	test('supports innerHTML, getHTML, setHTMLUnsafe, and getElementById', () => {
		const doc = new VirtualDOMParser().parseFromString('<div/>', 'text/xml');
		const sr = new VirtualShadowRoot(doc.documentElement, { mode: 'closed' });

		sr.innerHTML = '<section><span id="inner">ok</span></section>';
		assert.equal(sr.getHTML(), '<section><span id="inner">ok</span></section>');
		const found = sr.getElementById('inner');
		assert.ok(found);
		assert.equal(found.textContent, 'ok');
		assert.equal(sr.getElementById('missing'), null);

		sr.setHTMLUnsafe('<p id="p2">new</p>');
		assert.equal(sr.getElementById('inner'), null);
		assert.equal(sr.getElementById('p2').textContent, 'new');
		assert.deepEqual(sr.getAnimations(), []);
		assert.equal(sr.elementFromPoint(0, 0), null);
		assert.deepEqual(sr.elementsFromPoint(0, 0), []);
		assert.equal(sr.getSelection(), null);
	});
});
