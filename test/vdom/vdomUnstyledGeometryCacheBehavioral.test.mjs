import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('unstyled element zero-geometry reads are cached and invalidated on style or host mutations', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const div = doc.createElement('div');
	body.appendChild(div);
	html.appendChild(body);
	doc.appendChild(html);

	// First read populates _zeroGeomVer; repeated reads return 0 without recomputing.
	assert.equal(div.scrollTop, 0);
	assert.equal(div.scrollLeft, 0);
	assert.equal(div.clientWidth, 0);
	assert.equal(div.clientHeight, 0);
	assert.equal(div.offsetWidth, 0);
	assert.equal(div.offsetHeight, 0);
	assert.equal(div._zeroGeomVer, doc._layoutMutationVersion);

	// Setting inline width invalidates the zero-geometry shortcut immediately.
	div.style.setProperty('width', '120px');
	div.style.setProperty('height', '45px');
	assert.equal(div.clientWidth, 120);
	assert.equal(div.clientHeight, 45);
	assert.equal(div.offsetWidth, 120);
	assert.equal(div.offsetHeight, 45);

	// Attaching a geometryReader overrides cached zero metrics on another unstyled element.
	const other = doc.createElement('div');
	body.appendChild(other);
	assert.equal(other.clientWidth, 0);
	assert.equal(other._zeroGeomVer, doc._layoutMutationVersion);

	doc.geometryReader = (nodeId) =>
		nodeId === other.nodeId
			? {
					x: 0,
					y: 0,
					width: 300,
					height: 80,
					top: 0,
					left: 0,
					right: 300,
					bottom: 80,
					offsetWidth: 300,
					offsetHeight: 80,
					clientWidth: 300,
					clientHeight: 80,
					scrollWidth: 300,
					scrollHeight: 80,
					scrollTop: 12,
					scrollLeft: 4,
				}
			: null;
	assert.equal(other.clientWidth, 300);
	assert.equal(other.clientHeight, 80);
	assert.equal(other.scrollTop, 12);
	assert.equal(other.scrollLeft, 4);
});

test('html and body elements do not freeze zero-geometry cache', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);

	assert.equal(html.clientWidth, 0);
	assert.equal(body.clientWidth, 0);
	assert.equal(html._zeroGeomVer, -1);
	assert.equal(body._zeroGeomVer, -1);
});
