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

test('getElementsByClassName raw-key fast hit preserves exact parity across single, multi, padded, empty, and mutated queries', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const cards = [];
	const featured = [];
	for (let i = 0; i < 40; i++) {
		const el = doc.createElement('article');
		if (i % 2 === 0) {
			el.setAttribute('class', 'card featured');
			cards.push(el);
			featured.push(el);
		} else {
			el.setAttribute('class', 'card');
			cards.push(el);
		}
		main.appendChild(el);
	}

	// Empty and whitespace-only inputs always return [].
	assert.deepEqual(Array.from(doc.getElementsByClassName('')), []);
	assert.deepEqual(Array.from(doc.getElementsByClassName('   \t ')), []);

	// Warm single and multi-class keys, then verify raw-key and padded hits match.
	assert.deepEqual(
		Array.from(doc.getElementsByClassName('featured')),
		featured,
	);
	assert.deepEqual(
		Array.from(doc.getElementsByClassName('  featured  ')),
		featured,
	);
	assert.deepEqual(
		Array.from(doc.getElementsByClassName('card featured')),
		featured,
	);
	assert.deepEqual(
		Array.from(doc.getElementsByClassName('  card   featured  ')),
		featured,
	);

	// Returned slice must not let callers mutate the cached array.
	const copy = doc.getElementsByClassName('featured');
	copy.pop();
	assert.equal(doc.getElementsByClassName('featured').length, featured.length);

	// Element-scoped query and class mutation invalidation stay accurate.
	assert.deepEqual(
		Array.from(main.getElementsByClassName('featured')),
		featured,
	);
	featured[0].setAttribute('class', 'card');
	assert.equal(doc.getElementsByClassName('featured').length, 19);
	assert.equal(doc.getElementsByClassName('card featured').length, 19);
});
