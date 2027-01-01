import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTransform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { transformReactTsx } from './src/realm/reactTsxRuntime.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return (await import(url)).transformReactTsx;
}

test('transformReactTsx auto-increments enums initialized with 0x and 0X hex literals', async () => {
	const transformReactTsx = await loadTransform();

	const upper = transformReactTsx('enum E { A = 0X10, B }').code;
	assert.match(upper, /E\[E\["B"\] = 17\] = "B";/);

	const upperMixed = transformReactTsx('enum E { A = 0XaF, B }').code;
	assert.match(upperMixed, /E\[E\["B"\] = 176\] = "B";/);

	const lower = transformReactTsx('enum E { A = 0x10, B }').code;
	assert.match(lower, /E\[E\["B"\] = 17\] = "B";/);

	const neg = transformReactTsx('enum E { A = -2, B }').code;
	assert.match(neg, /E\[E\["B"\] = -1\] = "B";/);
});
