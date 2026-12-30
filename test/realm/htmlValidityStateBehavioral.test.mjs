import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualValidityState } from './src/vdom/mdnHtmlElements.ts';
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
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualValidityState computes valid flag accurately across constraint flags', async () => {
	const { VirtualValidityState } = await loadModules();
	const base = {
		valueMissing: false,
		typeMismatch: false,
		patternMismatch: false,
		tooLong: false,
		tooShort: false,
		rangeUnderflow: false,
		rangeOverflow: false,
		stepMismatch: false,
		badInput: false,
		customError: false,
	};
	const ok = new VirtualValidityState(() => base);
	assert.equal(ok.valid, true);
	assert.equal(ok.valueMissing, false);

	const bad = new VirtualValidityState(() => ({
		...base,
		valueMissing: true,
		patternMismatch: true,
	}));
	assert.equal(bad.valid, false);
	assert.equal(bad.valueMissing, true);
	assert.equal(bad.patternMismatch, true);
	assert.equal(bad.typeMismatch, false);

	const custom = new VirtualValidityState(() => ({
		...base,
		customError: true,
	}));
	assert.equal(custom.valid, false);
	assert.equal(custom.customError, true);
});
