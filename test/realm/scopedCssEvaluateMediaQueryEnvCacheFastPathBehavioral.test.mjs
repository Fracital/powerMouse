import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { evaluateMediaQuery } from './src/vdom/ScopedCSS.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('evaluateMediaQuery: per-env cache hits cleanly and invalidates on in-place env mutation', async () => {
	const { evaluateMediaQuery } = await loadScopedCss();

	const env = {
		width: 1280,
		height: 800,
		colorScheme: 'light',
		mediaType: 'screen',
		dpr: 1,
		reducedMotion: 'no-preference',
	};

	// initial evaluation and repeated cache hits
	assert.equal(evaluateMediaQuery('(min-width: 1024px)', env), true);
	assert.equal(evaluateMediaQuery('(min-width: 1024px)', env), true);
	assert.equal(evaluateMediaQuery('(prefers-color-scheme: dark)', env), false);
	assert.equal(evaluateMediaQuery('(prefers-color-scheme: dark)', env), false);
	assert.equal(evaluateMediaQuery('(max-width: 768px)', env), false);
	assert.equal(
		evaluateMediaQuery('screen and (min-resolution: 2dppx)', env),
		false,
	);

	// mutate env in place: cache must invalidate and return new results
	env.width = 640;
	assert.equal(evaluateMediaQuery('(min-width: 1024px)', env), false);
	assert.equal(evaluateMediaQuery('(max-width: 768px)', env), true);

	env.colorScheme = 'dark';
	assert.equal(evaluateMediaQuery('(prefers-color-scheme: dark)', env), true);

	env.dpr = 2;
	assert.equal(
		evaluateMediaQuery('screen and (min-resolution: 2dppx)', env),
		true,
	);

	// distinct env object gets its own independent cache
	const otherEnv = {
		width: 1920,
		height: 1080,
		colorScheme: 'light',
		mediaType: 'screen',
		dpr: 1,
	};
	assert.equal(evaluateMediaQuery('(min-width: 1024px)', otherEnv), true);
	assert.equal(evaluateMediaQuery('(min-width: 1024px)', env), false);

	// comment-only and empty queries return true
	assert.equal(evaluateMediaQuery('', env), true);
	assert.equal(evaluateMediaQuery('all', env), true);
	assert.equal(evaluateMediaQuery('/* empty */', env), true);
});
