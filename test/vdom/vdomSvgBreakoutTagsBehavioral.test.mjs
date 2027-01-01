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
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#vdom-svg-breakout-w761`
);

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';

test('HTML breakout tags inside svg pop back to HTML parent as siblings', () => {
	const doc = new VirtualDocument();
	const host = doc.createElement('section');
	host.innerHTML = '<svg><div>x</div></svg>';

	assert.equal(host.children.length, 2);
	assert.equal(host.children[0].localName, 'svg');
	assert.equal(host.children[0].namespaceURI, SVG_NS);
	assert.equal(host.children[0].children.length, 0);
	assert.equal(host.children[1].localName, 'div');
	assert.equal(host.children[1].namespaceURI, HTML_NS);
	assert.equal(host.children[1].textContent, 'x');

	host.innerHTML = '<svg><g><rect/><p>after</p></g></svg>';
	assert.equal(host.children.length, 2);
	assert.equal(host.children[0].localName, 'svg');
	assert.equal(host.children[0].children[0].localName, 'g');
	assert.equal(host.children[0].children[0].children.length, 1);
	assert.equal(host.children[0].children[0].children[0].localName, 'rect');
	assert.equal(host.children[0].children[0].children[0].namespaceURI, SVG_NS);
	assert.equal(host.children[1].localName, 'p');
	assert.equal(host.children[1].namespaceURI, HTML_NS);
	assert.equal(host.children[1].textContent, 'after');
});

test('div inside foreignObject stays nested in XHTML namespace', () => {
	const doc = new VirtualDocument();
	const host = doc.createElement('section');
	host.innerHTML =
		'<svg><foreignObject><div>inside</div></foreignObject></svg>';

	assert.equal(host.children.length, 1);
	const svg = host.children[0];
	assert.equal(svg.localName, 'svg');
	assert.equal(svg.namespaceURI, SVG_NS);
	const fo = svg.children[0];
	assert.equal(fo.localName, 'foreignobject');
	assert.equal(fo.namespaceURI, SVG_NS);
	assert.equal(fo.children.length, 1);
	assert.equal(fo.children[0].localName, 'div');
	assert.equal(fo.children[0].namespaceURI, HTML_NS);
	assert.equal(fo.children[0].textContent, 'inside');
});
