import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/bootstrapper/SearchBuilder.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { default: SearchBuilder } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#search-builder-w778`
);

const sb = new SearchBuilder('https://search.example/?q=%s');

test('SearchBuilder handles search queries, blocked schemes, and passed schemes', () => {
	assert.equal(
		sb.query('  hello world  '),
		'https://search.example/?q=hello%20world',
	);
	assert.equal(sb.query('1.5'), 'https://search.example/?q=1.5');
	assert.equal(
		sb.query('javascript:alert(1)'),
		'https://search.example/?q=javascript%3Aalert(1)',
	);
	assert.equal(
		sb.query('chrome://settings'),
		'https://search.example/?q=chrome%3A%2F%2Fsettings',
	);
	assert.equal(
		sb.query('HTTPS://EXAMPLE.COM/a b'),
		'https://example.com/a%20b',
	);
	assert.equal(sb.query('about:blank'), 'about:blank');
	assert.equal(sb.query('data:text/plain,hi'), 'data:text/plain,hi');
	assert.equal(
		sb.query('ftp://files.example.org/x'),
		'ftp://files.example.org/x',
	);
	assert.equal(
		sb.query('view-source:https://example.com'),
		'view-source:https://example.com',
	);
});

test('SearchBuilder upgrades public domains to https and keeps private/IP/port hosts on http', () => {
	assert.equal(sb.query('example.com'), 'https://example.com/');
	assert.equal(
		sb.query('example.com/a b?x=1#h'),
		'https://example.com/a%20b?x=1#h',
	);
	assert.equal(sb.query('example.com:443'), 'http://example.com:443/');
	assert.equal(sb.query('localhost:8080/app'), 'http://localhost:8080/app');
	assert.equal(sb.query('192.168.1.10'), 'http://192.168.1.10/');
	assert.equal(sb.query('[::1]:3000/api'), 'http://[::1]:3000/api');
	assert.equal(sb.query('app.local'), 'http://app.local/');
	assert.equal(sb.query('site.test/x'), 'http://site.test/x');
	assert.equal(sb.query('intranet:8080'), 'http://intranet:8080/');
	assert.equal(
		sb.query('user@example.com'),
		'https://search.example/?q=user%40example.com',
	);
});
