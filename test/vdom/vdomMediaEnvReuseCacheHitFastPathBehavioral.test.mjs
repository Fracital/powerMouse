import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadEvaluateMediaQuery() {
	const entry = path.join(ROOT, 'src/vdom/ScopedCSS.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { evaluateMediaQuery } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('vdomWorker and WorkerDomBridge reuse immutable mediaEnv references for evaluateMediaQuery WeakMap cache', async () => {
	const workerSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/vdomWorker.ts'),
		'utf8',
	);
	const bridgeSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/WorkerDomBridge.ts'),
		'utf8',
	);
	assert.equal(workerSrc.includes('this.cachedMediaEnv'), true);
	assert.equal(workerSrc.includes('evaluateCssMediaQuery(query, env)'), true);
	assert.equal(bridgeSrc.includes('currentMediaEnv()'), true);
	assert.equal(
		bridgeSrc.includes('evaluateMediaQuery(media, currentMediaEnv())'),
		true,
	);

	// Verify immutable-replace contract matches evaluateMediaQuery's WeakMap cache semantics
	const { evaluateMediaQuery } = await loadEvaluateMediaQuery();
	let w = 800;
	let env = null;
	const getEnv = () => {
		if (!env || env.width !== w) {
			env = {
				width: w,
				height: 600,
				colorScheme: 'light',
				mediaType: 'screen',
				dpr: 1,
			};
		}
		return env;
	};
	const first = getEnv();
	assert.equal(evaluateMediaQuery('(min-width: 1000px)', first), false);
	assert.equal(getEnv(), first);
	assert.equal(evaluateMediaQuery('(min-width: 1000px)', getEnv()), false);
	w = 1200;
	const second = getEnv();
	assert.notEqual(second, first);
	assert.equal(evaluateMediaQuery('(min-width: 1000px)', second), true);
});
