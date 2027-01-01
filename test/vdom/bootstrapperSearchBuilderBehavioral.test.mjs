import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSearchBuilder() {
	const built = await esbuild.build({
		entryPoints: [path.resolve('src/bootstrapper/SearchBuilder.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return (await import(url)).default;
}

test('SearchBuilder handles passed/blocked schemes, words, https upgrades, localhost, and bare hosts', async () => {
	const SearchBuilder = await loadSearchBuilder();
	const sb = new SearchBuilder('https://search.example/?q=%s');

	// Allowed schemes normalized by URL()
	assert.equal(sb.query('  HTTPS://EXAMPLE.COM  '), 'https://example.com/');
	assert.equal(sb.query('about:blank'), 'about:blank');
	assert.equal(sb.query('data:text/plain,hi'), 'data:text/plain,hi');
	assert.equal(
		sb.query('ftp://files.example.org/a'),
		'ftp://files.example.org/a',
	);

	// Blocked or unknown schemes fall back to search
	assert.equal(
		sb.query('javascript:alert(1)'),
		'https://search.example/?q=javascript%3Aalert(1)',
	);
	assert.equal(
		sb.query('chrome://settings'),
		'https://search.example/?q=chrome%3A%2F%2Fsettings',
	);
	assert.equal(
		sb.query('foo:bar baz'),
		'https://search.example/?q=foo%3Abar%20baz',
	);

	// Words and decimal numbers are searched
	assert.equal(
		sb.query('hello world'),
		'https://search.example/?q=hello%20world',
	);
	assert.equal(sb.query('1.5'), 'https://search.example/?q=1.5');
	assert.equal(sb.query('intranet'), 'https://search.example/?q=intranet');

	// Public bare host upgrades to https; spaces in path encoded
	assert.equal(sb.query('example.com/a b'), 'https://example.com/a%20b');

	// localhost, IPv4, IPv6, private TLD, and host:port stay http
	assert.equal(sb.query('localhost'), 'http://localhost/');
	assert.equal(sb.query('localhost:8080/app'), 'http://localhost:8080/app');
	assert.equal(sb.query('sub.localhost'), 'http://sub.localhost/');
	assert.equal(sb.query('192.168.0.1'), 'http://192.168.0.1/');
	assert.equal(sb.query('[::1]'), 'http://[::1]/');
	assert.equal(sb.query('printer.local'), 'http://printer.local/');
	assert.equal(sb.query('intranet:3000'), 'http://intranet:3000/');
	assert.equal(sb.query('example.com:8443'), 'http://example.com:8443/');
});
