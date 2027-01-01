import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('createElement simple ASCII fast path and createTextNode sink guard preserve validation and mutation events', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();

	const el = doc.createElement('article');
	assert.equal(el.localName, 'article');
	assert.equal(el.namespaceURI, 'http://www.w3.org/1999/xhtml');

	const custom = doc.createElement('my-widget-2');
	assert.equal(custom.localName, 'my-widget-2');

	// Uppercase and invalid names still go through full XML validation.
	const div = doc.createElement('DIV');
	assert.equal(div.localName, 'div');
	assert.throws(() => doc.createElement(''), /InvalidCharacterError/);
	assert.throws(() => doc.createElement('1bad'), /InvalidCharacterError/);
	assert.throws(() => doc.createElement('bad name'), /InvalidCharacterError/);

	// Non-string data still coerces in createTextNode and createComment.
	const beforeVer = doc._layoutMutationVersion;
	const t = doc.createTextNode(123);
	assert.equal(t.data, '123');
	assert.equal(doc._layoutMutationVersion, beforeVer + 1);
	const c = doc.createComment(456);
	assert.equal(c.data, '456');

	// Live mutation sink still receives createText and createElement events.
	const events = [];
	doc.setMutationSink((ev) => events.push(ev));
	doc.createElement('span');
	doc.createTextNode('hi');
	assert.equal(events.length, 2);
	assert.equal(events[0].kind, 'createElement');
	assert.equal(events[0].tagName, 'span');
	assert.equal(events[1].kind, 'createText');
	assert.equal(events[1].data, 'hi');
});
