import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadClientHints() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseDelegateCH } from './src/server/clientHints.ts';`,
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
	return import(url);
}

test('parseDelegateCH normalizes origins, handles empty/duplicate entries, and drops invalid values', async () => {
	const { parseDelegateCH } = await loadClientHints();

	assert.equal(parseDelegateCH('').size, 0);
	assert.equal(parseDelegateCH('   ; ;  ').size, 0);

	// Duplicate hint within a single delegate-ch header merges origins (E426)
	const dup = parseDelegateCH(
		'Sec-CH-UA-Arch https://first.example/a?x=1; ' +
			'sec-ch-ua-arch https://second.example:443/b#frag',
	);
	assert.deepEqual(dup.get('sec-ch-ua-arch'), [
		'https://first.example',
		'https://second.example',
	]);

	// Hint with no valid origins keeps an empty origin list
	const noValid = parseDelegateCH(
		'sec-ch-ua-model javascript:alert(1) data:text/html,hi ftp://f.example/x',
	);
	assert.deepEqual(noValid.get('sec-ch-ua-model'), []);

	// Non-hint names and Object.prototype property names are ignored
	const bad = parseDelegateCH(
		'toString https://a.example; constructor https://b.example; not-a-hint https://c.example',
	);
	assert.equal(bad.size, 0);

	// Hint with explicit no origins and whitespace
	const bare = parseDelegateCH('  SEC-CH-UA-FULL-VERSION-LIST  ; ');
	assert.deepEqual(bare.get('sec-ch-ua-full-version-list'), []);
});
