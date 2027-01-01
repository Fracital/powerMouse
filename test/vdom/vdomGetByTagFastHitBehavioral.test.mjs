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

test('getElementsByTagName raw-key fast hit preserves case-insensitive, wildcard, copy isolation, and invalidation semantics', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const articles = [];
	for (let i = 0; i < 40; i++) {
		const el = doc.createElement(i % 2 === 0 ? 'article' : 'section');
		if (i % 2 === 0) articles.push(el);
		main.appendChild(el);
	}

	assert.deepEqual(Array.from(doc.getElementsByTagName('article')), articles);
	assert.deepEqual(Array.from(doc.getElementsByTagName('ARTICLE')), articles);
	assert.deepEqual(Array.from(doc.getElementsByTagName('Article')), articles);
	assert.equal(doc.getElementsByTagName('*').length, 41);

	// Caller mutation must not corrupt the cached array.
	const copy = doc.getElementsByTagName('article');
	copy.pop();
	assert.equal(doc.getElementsByTagName('article').length, 20);

	// Element-scoped query and mutations stay accurate.
	assert.deepEqual(Array.from(main.getElementsByTagName('article')), articles);
	main.appendChild(doc.createElement('article'));
	assert.equal(doc.getElementsByTagName('article').length, 21);
	assert.equal(doc.getElementsByTagName('ARTICLE').length, 21);
	assert.equal(doc.getElementsByTagName('*').length, 42);
});
