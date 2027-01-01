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

test('cold element-scoped querySelector, querySelectorAll, and getElementsBy* populate and reuse doc caches', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const app = doc.createElement('div');
	app.setAttribute('class', 'r-3');
	body.appendChild(app);
	html.appendChild(body);
	doc.appendChild(html);

	for (let i = 0; i < 30; i++) {
		const el = doc.createElement('div');
		el.setAttribute('class', `r-${i % 10}`);
		app.appendChild(el);
	}
	const span = doc.createElement('span');
	span.setAttribute('class', 'only-span');
	app.appendChild(span);

	// Doc caches start completely cold.
	assert.equal(doc._classQueryCache.size, 0);
	assert.equal(doc._tagQueryCache.size, 0);

	// Cold element-scoped querySelectorAll populates _classQueryCache and excludes self.
	const r3 = app.querySelectorAll('.r-3');
	assert.equal(r3.length, 3);
	assert.ok(!r3.includes(app));
	assert.ok(doc._classQueryCache.has('r-3'));

	// Cold element-scoped querySelector populates _tagQueryCache.
	assert.equal(app.querySelector('span'), span);
	assert.ok(doc._tagQueryCache.has('span'));

	// Cold element-scoped getElementsByClassName / getElementsByTagName populate doc caches.
	const onlySpan = app.getElementsByClassName('only-span');
	assert.equal(onlySpan.length, 1);
	assert.equal(onlySpan[0], span);
	assert.ok(doc._classQueryCache.has('only-span'));

	const divs = app.getElementsByTagName('div');
	assert.equal(divs.length, 30);
	assert.ok(doc._tagQueryCache.has('div'));

	// Mutations invalidate doc cache cleanly.
	const extra = doc.createElement('span');
	extra.setAttribute('class', 'only-span');
	app.appendChild(extra);
	assert.equal(app.getElementsByClassName('only-span').length, 2);
	assert.equal(r3.length, 3);
});

test('cold detached element queries do not touch document caches', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const detached = doc.createElement('div');
	const child = doc.createElement('span');
	child.setAttribute('class', 'det');
	detached.appendChild(child);

	assert.equal(detached.querySelector('.det'), child);
	assert.equal(detached.querySelectorAll('span').length, 1);
	assert.equal(detached.getElementsByClassName('det').length, 1);
	assert.equal(detached.getElementsByTagName('span').length, 1);
	assert.equal(doc._classQueryCache.size, 0);
	assert.equal(doc._tagQueryCache.size, 0);
});
