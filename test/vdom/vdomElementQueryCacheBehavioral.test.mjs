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

test('element-scoped querySelector and querySelectorAll reuse doc caches with subtree filtering', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const left = doc.createElement('div');
	left.setAttribute('id', 'left');
	left.setAttribute('class', 'r-3');
	const right = doc.createElement('div');
	right.setAttribute('id', 'right');
	right.setAttribute('class', 'r-3');
	body.appendChild(left);
	body.appendChild(right);
	html.appendChild(body);
	doc.appendChild(html);

	const leftMatch = doc.createElement('span');
	leftMatch.setAttribute('class', 'r-3');
	left.appendChild(leftMatch);
	const rightMatch = doc.createElement('span');
	rightMatch.setAttribute('class', 'r-3');
	right.appendChild(rightMatch);

	// Warm document caches.
	assert.equal(doc.querySelectorAll('span').length, 2);
	assert.equal(doc.querySelectorAll('.r-3').length, 4);

	// Element-scoped querySelector returns first strict descendant match.
	assert.equal(body.querySelector('span'), leftMatch);
	assert.equal(left.querySelector('span'), leftMatch);
	assert.equal(right.querySelector('span'), rightMatch);
	assert.equal(left.querySelector('.r-3'), leftMatch);
	assert.equal(right.querySelector('.r-3'), rightMatch);
	assert.equal(left.querySelector('div'), null);
	assert.equal(left.querySelector('.missing'), null);

	// Element-scoped querySelectorAll returns static snapshots excluding self and siblings.
	const leftAll = left.querySelectorAll('.r-3');
	assert.deepEqual(leftAll, [leftMatch]);
	const rightAll = right.querySelectorAll('span');
	assert.deepEqual(rightAll, [rightMatch]);

	// Mutations invalidate doc cache and keep prior snapshot static.
	const added = doc.createElement('span');
	added.setAttribute('class', 'r-3');
	right.appendChild(added);
	assert.equal(rightAll.length, 1);
	assert.equal(right.querySelectorAll('span').length, 2);
	assert.equal(right.querySelectorAll('.r-3').length, 2);
	assert.equal(left.querySelectorAll('.r-3').length, 1);
});

test('element-scoped querySelector ignores doc cache for detached nodes', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);

	assert.equal(doc.querySelector('span'), null);
	assert.equal(doc.querySelector('.r-3'), null);

	const detached = doc.createElement('div');
	const child = doc.createElement('span');
	child.setAttribute('class', 'r-3');
	detached.appendChild(child);

	assert.equal(detached.querySelector('span'), child);
	assert.equal(detached.querySelector('.r-3'), child);
});
