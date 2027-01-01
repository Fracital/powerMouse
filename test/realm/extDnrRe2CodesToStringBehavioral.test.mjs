import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/extensions/dnr/re2.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { compileRE2, replaceFirst } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('re2 compileRE2 extracts required literals and replaceFirst matches cleanly', () => {
	const res = compileRE2('https://example\\.com/api/([a-z0-9]+)', {
		caseSensitive: false,
		requireCapturing: true,
	});
	assert.equal(res.ok, true);
	assert.ok(res.required.length > 0);

	const longLiteral = 'a'.repeat(32);
	const longRes = compileRE2(longLiteral, {
		caseSensitive: true,
		requireCapturing: false,
	});
	assert.equal(longRes.ok, true);
	assert.equal(
		replaceFirst(
			`x${longLiteral}y`,
			{
				pattern: longLiteral,
				options: { caseSensitive: true, requireCapturing: false },
			},
			'Z',
		),
		'xZy',
	);
});
