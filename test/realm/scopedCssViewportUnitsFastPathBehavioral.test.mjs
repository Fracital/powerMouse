import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/ScopedCSS.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('scopeViewportUnitsInValue rewrites viewport units accurately with direct string concat and unit guards', async () => {
	const { scopeViewportUnitsInValue } = await loadScopedCss();

	const cases = [
		['100vw', '100cqw'],
		['50VH', '50cqh'],
		['12.5dvh', '12.5cqh'],
		['10svmin 20lvmax 30dvi 40lvb', '10cqmin 20cqmax 30cqi 40cqb'],
		['calc(100vh - 20px + 5vw)', 'calc(100cqh - 20px + 5cqw)'],
		['1.5e1vw', '1.5e1cqw'],
		['.5vw', '.5cqw'],
		['url("100vw.png") 50vh', 'url("100vw.png") 50cqh'],
		['"100vw" 10px 2rem', '"100vw" 10px 2rem'],
		['--var-100vw', '--var-100vw'],
		['10px 20em 30rem 40ch 50% 60vmax', '10px 20em 30rem 40ch 50% 60cqmax'],
		['0deg 10px 20ms 30vmin', '0deg 10px 20ms 30cqmin'],
		['100vhfoo', '100vhfoo'],
		['100vw', '100cqw'],
		['10px solid red', '10px solid red'],
	];
	for (const [input, expected] of cases) {
		assert.equal(scopeViewportUnitsInValue(input), expected, `for: ${input}`);
	}
});
