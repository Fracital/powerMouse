import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	entryPoints: [path.resolve('src/vdom/ScopedCSS.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { namespaceCustomPropertiesInValue } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('namespaceCustomPropertiesInValue prefixes unprefixed var() references without touching strings or already-prefixed ones', () => {
	assert.equal(namespaceCustomPropertiesInValue('red', 'p1'), 'red');
	assert.equal(
		namespaceCustomPropertiesInValue('var(--color-primary, #fff)', 'p1'),
		'var(--p1-color-primary, #fff)',
	);
	assert.equal(
		namespaceCustomPropertiesInValue('var(--p1-color, var(--bg))', 'p1'),
		'var(--p1-color, var(--p1-bg))',
	);
	assert.equal(
		namespaceCustomPropertiesInValue(
			'linear-gradient(var(--c1), var(--p1-c2, var(--c3)), var(--c4))',
			'p1',
		),
		'linear-gradient(var(--p1-c1), var(--p1-c2, var(--p1-c3)), var(--p1-c4))',
	);
	assert.equal(
		namespaceCustomPropertiesInValue('VAR(  --x, var(--y))', 'p1'),
		'VAR(  --p1-x, var(--p1-y))',
	);
	assert.equal(
		namespaceCustomPropertiesInValue(
			'content: "var(--skip)"; color: var(--keep)',
			'p1',
		),
		'content: "var(--skip)"; color: var(--p1-keep)',
	);
	assert.equal(
		namespaceCustomPropertiesInValue('myvar(--skip)', 'p1'),
		'myvar(--skip)',
	);
});
