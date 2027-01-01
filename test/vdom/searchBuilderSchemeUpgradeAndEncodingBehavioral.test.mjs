import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadSearchBuilder() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { default as SearchBuilder } from './src/bootstrapper/SearchBuilder.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	const mod = await import(url);
	return mod.SearchBuilder;
}

const TEMPLATE = 'https://search.example/?q=%s';

test('SearchBuilder passes allowed schemes and searches disallowed or invalid ones', async () => {
	const SearchBuilder = await loadSearchBuilder();
	const sb = new SearchBuilder(TEMPLATE);

	assert.equal(
		sb.query('  HTTPS://EXAMPLE.COM/a b  '),
		'https://example.com/a%20b',
	);
	assert.equal(sb.query('http://example.org/p'), 'http://example.org/p');
	assert.equal(
		sb.query('ftp://files.example.com/x'),
		'ftp://files.example.com/x',
	);
	assert.equal(sb.query('mailto:user@example.com'), 'mailto:user@example.com');
	assert.equal(sb.query('data:text/plain,hi'), 'data:text/plain,hi');
	assert.equal(sb.query('about:blank'), 'about:blank');
	assert.equal(sb.query('tel:+15551234567'), 'tel:+15551234567');
	assert.equal(sb.query('sms:+15551234567'), 'sms:+15551234567');
	assert.equal(
		sb.query('view-source:https://example.com/'),
		'view-source:https://example.com/',
	);

	// Disallowed or unknown schemes fall back to search template.
	for (const input of [
		'javascript:alert(1)',
		'chrome://settings',
		'custom:value',
	]) {
		assert.equal(
			sb.query(input),
			TEMPLATE.replace('%s', encodeURIComponent(input)),
		);
	}

	// Malformed URL with an allowed scheme falls back to search template.
	const bad = 'https://[not-valid';
	assert.equal(sb.query(bad), TEMPLATE.replace('%s', encodeURIComponent(bad)));
});

test('SearchBuilder upgrades public hosts to https and keeps private/IP/port hosts on http', async () => {
	const SearchBuilder = await loadSearchBuilder();
	const sb = new SearchBuilder(TEMPLATE);

	assert.equal(sb.query('example.com'), 'https://example.com/');
	assert.equal(
		sb.query('EXAMPLE.COM/path name?a=1#h'),
		'https://example.com/path%20name?a=1#h',
	);

	// Ports stay on http:// and are not mistaken for schemes.
	assert.equal(sb.query('example.com:443'), 'http://example.com:443/');
	assert.equal(sb.query('example.com:8443/x'), 'http://example.com:8443/x');
	assert.equal(sb.query('localhost:8080/x'), 'http://localhost:8080/x');
	assert.equal(sb.query('intranet:8080'), 'http://intranet:8080/');

	// Private TLDs, IPv4, and IPv6 stay on http://.
	for (const host of [
		'localhost',
		'app.localhost',
		'printer.local',
		'site.test',
		'box.internal',
		'node.lan',
		'hidden.onion',
		'192.168.0.1',
		'[::1]',
		'[2001:db8::1]',
	]) {
		const out = sb.query(host);
		assert.ok(
			out.startsWith('http://'),
			`expected http:// for ${host}, got ${out}`,
		);
	}
});

test('SearchBuilder encodes non-host search queries with encodeURIComponent', async () => {
	const SearchBuilder = await loadSearchBuilder();
	const sb = new SearchBuilder(TEMPLATE);

	const queries = [
		'1.5',
		'hello world & more',
		'a+b=c%20',
		'user@example.com',
		'foo..bar',
		'',
	];
	for (const q of queries) {
		assert.equal(
			sb.query(q),
			TEMPLATE.replace('%s', encodeURIComponent(q.trim())),
		);
	}
});
