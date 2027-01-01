import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('VirtualDocument.body supports frameset and spec-compliant setter', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const html = doc.createElement('html');

	// Setting body with no documentElement throws HierarchyRequestError.
	assert.throws(
		() => {
			doc.body = doc.createElement('body');
		},
		(err) => err && err.name === 'HierarchyRequestError',
	);

	doc.appendChild(html);
	assert.equal(doc.body, null);

	// Invalid element type or null throws HierarchyRequestError.
	assert.throws(
		() => {
			doc.body = doc.createElement('div');
		},
		(err) => err && err.name === 'HierarchyRequestError',
	);
	assert.throws(
		() => {
			doc.body = null;
		},
		(err) => err && err.name === 'HierarchyRequestError',
	);

	// Appends body when none exists.
	const b1 = doc.createElement('body');
	b1.id = 'b1';
	doc.body = b1;
	assert.equal(doc.body, b1);
	assert.equal(b1.parentNode, html);

	// Replaces existing body with frameset.
	const fs = doc.createElement('frameset');
	doc.body = fs;
	assert.equal(doc.body, fs);
	assert.equal(b1.parentNode, null);
	assert.equal(fs.parentNode, html);

	// Setting the same element again is a no-op.
	doc.body = fs;
	assert.equal(doc.body, fs);

	// Non-HTML namespace body throws HierarchyRequestError.
	const svgBody = doc.createElementNS('http://www.w3.org/2000/svg', 'body');
	assert.throws(
		() => {
			doc.body = svgBody;
		},
		(err) => err && err.name === 'HierarchyRequestError',
	);

	// scrollingElement returns documentElement in standards mode and body in BackCompat.
	assert.equal(doc.scrollingElement, html);
	Object.defineProperty(doc, 'compatMode', {
		value: 'BackCompat',
		configurable: true,
	});
	assert.equal(doc.scrollingElement, fs);
});
