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

test(':target matches element id against percent-decoded document hash', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument({ url: 'https://example.com/page#sec-1' });
	const root = doc.createElement('div');
	const sec1 = doc.createElement('section');
	sec1.id = 'sec-1';
	const sec2 = doc.createElement('section');
	sec2.id = 'sec 2';
	const noId = doc.createElement('div');
	root.appendChild(sec1);
	root.appendChild(sec2);
	root.appendChild(noId);
	doc.appendChild(root);

	assert.equal(sec1.matches(':target'), true);
	assert.equal(sec2.matches(':target'), false);
	assert.equal(noId.matches(':target'), false);
	assert.equal(doc.querySelector(':target'), sec1);

	doc.url = 'https://example.com/page#sec%202';
	assert.equal(sec1.matches(':target'), false);
	assert.equal(sec2.matches(':target'), true);

	doc.url = 'https://example.com/page#';
	assert.equal(sec1.matches(':target'), false);
	assert.equal(sec2.matches(':target'), false);
	assert.equal(doc.querySelector(':target'), null);

	doc.url = 'https://example.com/page';
	assert.equal(sec1.matches(':target'), false);
	assert.equal(sec2.matches(':target'), false);
});

test(':target respects location.hash over url', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument({ url: 'https://example.com/page#old' });
	const root = doc.createElement('div');
	const oldEl = doc.createElement('div');
	oldEl.id = 'old';
	const newEl = doc.createElement('div');
	newEl.id = 'new id';
	root.appendChild(oldEl);
	root.appendChild(newEl);
	doc.appendChild(root);

	doc.location = { hash: '#new%20id' };
	assert.equal(oldEl.matches(':target'), false);
	assert.equal(newEl.matches(':target'), true);

	doc.location = { hash: '' };
	assert.equal(oldEl.matches(':target'), false);
	assert.equal(newEl.matches(':target'), false);
});

test(':target works when VirtualDocument receives a URL string directly', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.com/page#frag');
	const root = doc.createElement('div');
	const frag = doc.createElement('section');
	frag.id = 'frag';
	root.appendChild(frag);
	doc.appendChild(root);

	assert.equal(doc.url, 'https://example.com/page#frag');
	assert.equal(frag.matches(':target'), true);
	assert.equal(doc.querySelector(':target'), frag);
});
