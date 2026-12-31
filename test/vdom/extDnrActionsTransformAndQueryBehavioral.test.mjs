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

test('modifiedQuery handles removeParams, replaceOnly, duplicate keys, and unchanged null', () => {
	assert.equal(mod.modifiedQuery('a=1&b=2', {}), null);
	assert.equal(
		mod.modifiedQuery('a=1&b=2', {
			addOrReplaceParams: [{ key: 'missing', value: 'x', replaceOnly: true }],
		}),
		null,
	);
	assert.equal(
		mod.modifiedQuery('k=1&drop=2&k=3&flag', {
			removeParams: ['drop'],
			addOrReplaceParams: [
				{ key: 'k', value: 'new' },
				{ key: 'added', value: '9' },
			],
		}),
		'k=new&k=3&flag=&added=9',
	);
});

test('transformUrl escapes path/query delimiters, wraps IPv6 host, preserves bare ?, and clears components', () => {
	const ipv6 = mod.transformUrl(new URL('http://example.com:8080/old?x=1#h'), {
		scheme: 'https',
		host: '::1',
		clearPort: true,
		path: 'a b?c#d',
		query: 'q=1#2',
		clearFragment: true,
	});
	assert.equal(ipv6, 'https://[::1]/a%20b%3Fc%23d?q=1%232');

	const bareQuery = mod.transformUrl(new URL('https://example.com/p?#top'), {
		addOrReplaceParams: [{ key: 'absent', value: '1', replaceOnly: true }],
	});
	assert.equal(bareQuery, 'https://example.com/p?#top');

	const cleared = mod.transformUrl(
		new URL('https://user:pass@example.com:8443/path?a=1#frag'),
		{
			clearPath: true,
			clearQuery: true,
			clearFragment: true,
		},
	);
	assert.equal(cleared, 'https://user:pass@example.com:8443/');
});

test('upgradeUrl upgrades http and ftp to https and returns null for other schemes', () => {
	assert.equal(
		mod.upgradeUrl(new URL('http://example.com/p?q=1#h')),
		'https://example.com/p?q=1#h',
	);
	assert.equal(
		mod.upgradeUrl(new URL('ftp://example.com/file')),
		'https://example.com/file',
	);
	assert.equal(mod.upgradeUrl(new URL('https://example.com/p')), null);
	assert.equal(mod.upgradeUrl(new URL('data:text/plain,hi')), null);
});
