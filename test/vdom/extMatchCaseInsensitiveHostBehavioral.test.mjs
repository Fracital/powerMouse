import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadMatch() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					hostPermitted,
					matchesPattern,
				} from './src/extensions/match.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('matchesPattern and hostPermitted match host component case-insensitively while keeping path case-sensitive', async () => {
	const { hostPermitted, matchesPattern } = await loadMatch();

	assert.equal(
		matchesPattern('https://EXAMPLE.COM/*', 'https://example.com/a'),
		true,
	);
	assert.equal(
		matchesPattern(
			'https://*.EXAMPLE.TEST/App/*',
			'https://sub.example.test/App/x',
		),
		true,
	);
	assert.equal(
		matchesPattern('https://EXAMPLE.TEST/App/*', 'https://example.test/app/x'),
		false,
	);
	assert.equal(
		hostPermitted(
			['https://CDN.EXAMPLE.ORG/*'],
			'https://cdn.example.org/a.js',
		),
		true,
	);
});
