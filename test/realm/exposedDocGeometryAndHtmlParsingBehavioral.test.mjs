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

describe('src/vdom/VirtualDOM.ts HTML parsing and geometry with _exposedDocument set', () => {
	test('innerHTML, outerHTML, insertAdjacentHTML/Text, geometry getters, and scrollTop use _ownerDocument', async () => {
		const doc = new VirtualDocument({ url: 'https://example.test/app/' });
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		const box = doc.createElement('div');
		body.appendChild(box);
		html.appendChild(body);
		doc.appendChild(html);

		doc.geometryReader = (nodeId) => {
			if (nodeId === box.nodeId) {
				return {
					x: 10,
					y: 20,
					width: 100,
					height: 50,
					top: 20,
					left: 10,
					right: 110,
					bottom: 70,
					offsetWidth: 102,
					offsetHeight: 52,
					clientWidth: 98,
					clientHeight: 48,
					scrollWidth: 200,
					scrollHeight: 150,
					scrollTop: 5,
					scrollLeft: 0,
				};
			}
			return null;
		};
		const scrolled = [];
		doc._onScrollTo = (id, x, y) => scrolled.push({ id, x, y });
		doc._exposedDocument = { isExposedWrapper: true };

		// Geometry getters must read from internal _ownerDocument.
		const rect = box.getBoundingClientRect();
		assert.equal(rect.width, 100);
		assert.equal(rect.height, 50);
		assert.equal(box.offsetWidth, 102);
		assert.equal(box.offsetHeight, 52);
		assert.equal(box.clientWidth, 98);
		assert.equal(box.clientHeight, 48);
		assert.equal(box.scrollWidth, 200);
		assert.equal(box.scrollHeight, 150);
		assert.equal(box.scrollTop, 5);

		// scrollTop setter invokes _onScrollTo and queues scroll event on internal doc.
		let scrollEvents = 0;
		box.addEventListener('scroll', () => {
			scrollEvents++;
		});
		box.scrollTop = 25;
		await Promise.resolve();
		assert.deepEqual(scrolled, [{ id: box.nodeId, x: undefined, y: 25 }]);
		assert.equal(scrollEvents, 1);

		// HTML parsing APIs must pass internal _ownerDocument to parseHTMLFragment/createTextNode.
		box.innerHTML = '<span>hi</span>';
		assert.equal(box.firstChild?.localName, 'span');
		box.insertAdjacentHTML('beforeend', '<em>!</em>');
		assert.equal(box.childNodes.length, 2);
		box.insertAdjacentText('afterbegin', 'pre-');
		assert.equal(box.textContent, 'pre-hi!');
		box.outerHTML = '<section id="replaced">done</section>';
		assert.equal(body.firstChild?.localName, 'section');
		assert.equal(doc.getElementById('replaced')?.textContent, 'done');
	});
});
