import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/extensions/dnr/actions.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { modifiedQuery } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('modifiedQuery fast path preserves exact remove, replace, replaceOnly, append, and unchanged semantics', () => {
	const transform = {
		removeParams: ['fbclid', 'utm_source'],
		addOrReplaceParams: [
			{ key: 'lang', value: 'en', replaceOnly: true },
			{ key: 'ref', value: 'stomp', replaceOnly: false },
		],
	};

	// Unchanged (replaceOnly key absent, no remove match, only append)
	assert.equal(
		modifiedQuery('a=1&b=2', {
			removeParams: ['utm_source'],
			addOrReplaceParams: [{ key: 'lang', value: 'en', replaceOnly: true }],
		}),
		null,
	);

	// Remove + replace + append
	assert.equal(
		modifiedQuery('utm_source=x&lang=fr&id=42&fbclid=9', transform),
		'lang=en&id=42&ref=stomp',
	);

	// Does not mutate caller addOrReplaceParams array
	assert.equal(transform.addOrReplaceParams.length, 2);
	assert.equal(
		modifiedQuery('flag&a=1&b=2', { removeParams: ['a'] }),
		'flag=&b=2',
	);
});
