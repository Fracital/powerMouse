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

test('VirtualDocument.getHTML serializes document tree and manual slotAssignment shadow roots', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const host = doc.createElement('div');
	const sr = host.attachShadow({
		mode: 'open',
		serializable: true,
		slotAssignment: 'manual',
	});
	sr.innerHTML = '<span>manual</span>';
	body.appendChild(host);
	html.appendChild(body);
	doc.appendChild(html);

	assert.equal(doc.getHTML(), '<html><body><div></div></body></html>');
	assert.equal(
		doc.getHTML({ serializableShadowRoots: true }),
		'<html><body><div><template shadowrootmode="open" shadowrootserializable="" shadowrootslotassignment="manual"><span>manual</span></template></div></body></html>',
	);
	assert.equal(
		doc.getHTML({ shadowRoots: [sr] }),
		'<html><body><div><template shadowrootmode="open" shadowrootserializable="" shadowrootslotassignment="manual"><span>manual</span></template></div></body></html>',
	);
});
