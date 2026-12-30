import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadSelectorEngine() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				parseNthExpr,
				matchesNth,
				computeSpecificity,
				matchesSelector,
			} from './src/vdom/SelectorEngine.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/SelectorEngine.ts behavioral', () => {
	test('parseNthExpr and matchesNth handle odd/even, An+B, -n+b, integers, and reject invalid input', async () => {
		const { parseNthExpr, matchesNth } = await loadSelectorEngine();

		assert.deepEqual(parseNthExpr('ODD'), { a: 2, b: 1 });
		assert.deepEqual(parseNthExpr('even'), { a: 2, b: 0 });
		assert.deepEqual(parseNthExpr('3n + 1'), { a: 3, b: 1 });
		assert.deepEqual(parseNthExpr('-n+3'), { a: -1, b: 3 });
		assert.deepEqual(parseNthExpr('+n-1'), { a: 1, b: -1 });
		assert.deepEqual(parseNthExpr('4'), { a: 0, b: 4 });
		assert.throws(() => parseNthExpr('foo'), SyntaxError);

		const firstThree = parseNthExpr('-n+3');
		assert.equal(matchesNth(1, firstThree), true);
		assert.equal(matchesNth(3, firstThree), true);
		assert.equal(matchesNth(4, firstThree), false);

		const everyThird = parseNthExpr('3n+1');
		assert.equal(matchesNth(1, everyThird), true);
		assert.equal(matchesNth(4, everyThird), true);
		assert.equal(matchesNth(2, everyThird), false);
	});

	test('computeSpecificity handles ids, classes, attrs, tags, :where, :is, :not, and pseudo-elements', async () => {
		const { computeSpecificity } = await loadSelectorEngine();

		assert.deepEqual(computeSpecificity('div'), [0, 0, 1]);
		assert.deepEqual(
			computeSpecificity('div.card[data-x="1"]#main'),
			[1, 2, 1],
		);
		assert.deepEqual(computeSpecificity('div:where(#a, .b)'), [0, 0, 1]);
		assert.deepEqual(computeSpecificity(':is(#a, .b)'), [1, 0, 0]);
		assert.deepEqual(computeSpecificity('p:not(.hidden)::before'), [0, 1, 2]);
		assert.deepEqual(computeSpecificity('a, #b'), [1, 0, 0]);
	});
});
