import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnCssomObservers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('evaluateMediaQueryString fast path matches default and overridden viewports across repeated cache hits', async () => {
	const { evaluateMediaQueryString } = await loadModule();

	// Repeated default viewport hits
	for (let i = 0; i < 3; i++) {
		assert.equal(evaluateMediaQueryString('(min-width: 768px)'), true);
		assert.equal(evaluateMediaQueryString('(max-width: 600px)'), false);
		assert.equal(
			evaluateMediaQueryString(
				'screen and (min-width: 1024px) and (hover: hover)',
			),
			true,
		);
		assert.equal(
			evaluateMediaQueryString('(prefers-color-scheme: dark)'),
			false,
		);
	}

	// Overridden viewports do not collide with default viewport cache entries
	assert.equal(
		evaluateMediaQueryString('(prefers-color-scheme: dark)', {
			colorScheme: 'dark',
		}),
		true,
	);
	assert.equal(
		evaluateMediaQueryString('(max-width: 600px)', { width: 375 }),
		true,
	);
	assert.equal(
		evaluateMediaQueryString('(min-width: 768px)', { width: 375 }),
		false,
	);
	assert.equal(evaluateMediaQueryString('(min-width: 768px)'), true);
});
