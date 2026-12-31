import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					modifiedQuery,
					transformUrl,
					upgradeUrl,
				} from './src/extensions/dnr/actions.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('modifiedQuery handles removeParams, replaceOnly, duplicate keys, and no-op null', () => {
	assert.equal(mod.modifiedQuery('a=1&b=2', {}), null);
	assert.equal(
		mod.modifiedQuery('a=1&b=2', {
			removeParams: ['c'],
			addOrReplaceParams: [{ key: 'missing', value: 'x', replaceOnly: true }],
		}),
		null,
	);
	assert.equal(
		mod.modifiedQuery('a=1&b=2&a=3&drop=9', {
			removeParams: ['drop'],
			addOrReplaceParams: [
				{ key: 'a', value: 'first', replaceOnly: true },
				{ key: 'added', value: 'yes', replaceOnly: false },
			],
		}),
		'a=first&b=2&a=3&added=yes',
	);
});

test('transformUrl escapes components, brackets IPv6, clears parts, and handles upgradeUrl', () => {
	const base = new URL('http://example.com:8080/old?a=1#frag');

	assert.equal(
		mod.transformUrl(base, {
			host: '2001:db8::1',
			clearPort: true,
			path: 'new path?q#h',
			query: 'x=1#2',
			clearFragment: true,
		}),
		'http://[2001:db8::1]/new%20path%3Fq%23h?x=1%232',
	);

	assert.equal(
		mod.transformUrl(new URL('http://example.com/a?'), { clearFragment: true }),
		'http://example.com/a?',
	);

	assert.equal(
		mod.transformUrl(base, {
			scheme: 'https',
			username: 'u',
			password: 'p',
			clearPath: true,
			clearQuery: true,
			fragment: 'end',
		}),
		'https://u:p@example.com:8080/#end',
	);

	assert.equal(mod.transformUrl(base, { port: 'notaport' }), null);

	assert.equal(
		mod.upgradeUrl(new URL('http://example.com/a?b=1')),
		'https://example.com/a?b=1',
	);
	assert.equal(
		mod.upgradeUrl(new URL('ftp://example.com/file')),
		'https://example.com/file',
	);
	assert.equal(mod.upgradeUrl(new URL('https://example.com/a')), null);
	assert.equal(mod.upgradeUrl(new URL('ws://example.com/s')), null);
});
