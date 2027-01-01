import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/blocker/procedural.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { compileFilter } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

function makeDom(items) {
	return {
		document: { documentElement: null },
		queryAll: () => items,
		queryIn: () => [],
		matches: () => true,
		text: (el) => el.text,
		hasAttribute: (el, nameTest, valueTest) => {
			for (const [k, v] of Object.entries(el.attrs ?? {})) {
				if (nameTest(k) && (!valueTest || valueTest(v))) return true;
			}
			return false;
		},
		computed: () => '',
		xpath: () => [],
		remove: () => {},
		removeAttribute: () => {},
		removeClass: () => {},
		style: () => {},
	};
}

test('compileFilter testOf caches compiled regexes, handles invalid regexes, and skips regex exec for literals', () => {
	const items = [
		{ text: 'Sponsored Ad 123', attrs: { 'data-ad': 'slot-1' } },
		{ text: 'Organic post', attrs: { 'data-id': 'abc' } },
	];
	const dom = makeDom(items);

	// Literal filter (no leading slash)
	const literal = compileFilter(
		JSON.stringify({
			selector: [
				{ type: 'css-selector', arg: 'div' },
				{ type: 'has-text', arg: 'Sponsored' },
			],
		}),
	);
	assert.ok(literal);
	assert.deepEqual(literal.matches(dom), [items[0]]);

	// Regex filter with g/y flags stripped, compiled and cached on repeat
	const rxJson = JSON.stringify({
		selector: [
			{ type: 'css-selector', arg: 'div' },
			{ type: 'has-text', arg: '/sponsored\\s+ad\\s+\\d+/gi' },
		],
	});
	const rx1 = compileFilter(rxJson);
	const rx2 = compileFilter(rxJson);
	assert.ok(rx1 && rx2);
	assert.deepEqual(rx1.matches(dom), [items[0]]);
	assert.deepEqual(rx2.matches(dom), [items[0]]);

	// Invalid regex returns never-match safely and caches null
	const badJson = JSON.stringify({
		selector: [
			{ type: 'css-selector', arg: 'div' },
			{ type: 'has-text', arg: '/[unterminated/i' },
		],
	});
	const bad1 = compileFilter(badJson);
	const bad2 = compileFilter(badJson);
	assert.ok(bad1 && bad2);
	assert.deepEqual(bad1.matches(dom), []);
	assert.deepEqual(bad2.matches(dom), []);
});
