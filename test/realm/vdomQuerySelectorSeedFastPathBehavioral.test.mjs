import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('querySelector and querySelectorAll stay exact when seeded from id/class/tag caches', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	for (let s = 0; s < 20; s++) {
		const sec = doc.createElement('section');
		sec.id = `card-${s}`;
		sec.className = s % 2 === 0 ? 'card even' : 'card odd';
		for (let i = 0; i < 5; i++) {
			const div = doc.createElement('div');
			div.className = `item-${i}`;
			div.id = `c${s}-i${i}`;
			sec.appendChild(div);
		}
		main.appendChild(sec);
	}

	// Warm class and tag caches before querying
	assert.equal(doc.getElementsByClassName('item-3').length, 20);
	assert.equal(doc.getElementsByTagName('div').length, 100);

	assert.equal(doc.querySelector('.item-3')?.id, 'c0-i3');
	assert.equal(doc.querySelector('div')?.id, 'c0-i0');
	assert.equal(doc.querySelector('section#card-10 > div.item-3')?.id, 'c10-i3');
	assert.equal(doc.querySelectorAll('section.even > div.item-3').length, 10);
	assert.equal(doc.querySelector('section.even > div#c10-i3')?.id, 'c10-i3');
	assert.equal(doc.querySelector('section.odd > div#c10-i3'), null);
	assert.equal(doc.querySelectorAll('section.odd > div#c10-i3').length, 0);

	// Mutate class and verify caches invalidate and stay consistent
	const target = doc.querySelector('#c10-i3');
	assert.ok(target);
	target.classList.remove('item-3');
	assert.equal(doc.querySelector('section#card-10 > div.item-3'), null);
	assert.equal(doc.querySelectorAll('section.even > div.item-3').length, 9);
});
