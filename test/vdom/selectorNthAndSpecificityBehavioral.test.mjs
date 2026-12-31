import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parseNthExpr,
					matchesNth,
					parseSelectorList,
					maxSpecificity,
					computeSpecificity,
				} from './src/vdom/SelectorEngine.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('parseNthExpr and matchesNth evaluate odd, even, An+B, -n+B, and reject invalid input', async () => {
	const { parseNthExpr, matchesNth } = await loadModule();

	assert.deepEqual(parseNthExpr('ODD'), { a: 2, b: 1 });
	assert.deepEqual(parseNthExpr('even'), { a: 2, b: 0 });
	assert.deepEqual(parseNthExpr('3n + 1'), { a: 3, b: 1 });
	assert.deepEqual(parseNthExpr('-n+3'), { a: -1, b: 3 });
	assert.deepEqual(parseNthExpr('+n - 2'), { a: 1, b: -2 });
	assert.deepEqual(parseNthExpr('4'), { a: 0, b: 4 });
	assert.throws(() => parseNthExpr('2n++1'), SyntaxError);

	const odd = parseNthExpr('odd');
	assert.equal(matchesNth(1, odd), true);
	assert.equal(matchesNth(2, odd), false);
	assert.equal(matchesNth(3, odd), true);

	const firstThree = parseNthExpr('-n+3');
	assert.equal(matchesNth(1, firstThree), true);
	assert.equal(matchesNth(3, firstThree), true);
	assert.equal(matchesNth(4, firstThree), false);

	const exact = parseNthExpr('0n+2');
	assert.equal(matchesNth(2, exact), true);
	assert.equal(matchesNth(3, exact), false);
});

test('computeSpecificity and maxSpecificity rank selector lists accurately', async () => {
	const { parseSelectorList, maxSpecificity, computeSpecificity } =
		await loadModule();

	assert.deepEqual(computeSpecificity('div'), [0, 0, 1]);
	assert.deepEqual(computeSpecificity('div.card:hover'), [0, 2, 1]);
	assert.deepEqual(computeSpecificity('#main .item > a'), [1, 1, 1]);
	assert.deepEqual(computeSpecificity(':where(#id.cls)'), [0, 0, 0]);
	assert.deepEqual(computeSpecificity(':is(div, #hero)'), [1, 0, 0]);

	const list = parseSelectorList('div.a, #nav li.active, span');
	assert.deepEqual(maxSpecificity(list), [1, 1, 1]);
});
