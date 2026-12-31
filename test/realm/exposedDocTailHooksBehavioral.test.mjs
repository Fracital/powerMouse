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

describe('src/vdom/VirtualDOM.ts tail ownerDocument internal hooks with _exposedDocument set', () => {
	test('href, src, form, scrollLeft, and animate use _ownerDocument instead of _exposedDocument', async () => {
		const doc = new VirtualDocument({ url: 'https://example.test/dir/page' });
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		const form = doc.createElement('form');
		form.id = 'f1';
		const input = doc.createElement('input');
		input.setAttribute('form', 'f1');
		const link = doc.createElement('a');
		link.setAttribute('href', 'next');
		const img = doc.createElement('img');
		img.setAttribute('src', '../a.png');
		const box = doc.createElement('div');
		body.append(form, input, link, img, box);
		html.appendChild(body);
		doc.appendChild(html);

		const scrolled = [];
		doc._onScrollTo = (id, x, y) => scrolled.push({ id, x, y });
		doc._exposedDocument = { isExposedWrapper: true };

		assert.equal(link.href, 'https://example.test/dir/next');
		assert.equal(img.src, 'https://example.test/a.png');
		assert.equal(input.form, form);

		let scrollEvents = 0;
		box.addEventListener('scroll', () => {
			scrollEvents++;
		});
		box.scrollLeft = 40;
		await Promise.resolve();
		assert.deepEqual(scrolled, [{ id: box.nodeId, x: 40, y: undefined }]);
		assert.equal(scrollEvents, 1);

		const anim = box.animate([{ opacity: 0 }, { opacity: 1 }], 100);
		assert.equal(anim.timeline, doc.timeline);
	});
});
