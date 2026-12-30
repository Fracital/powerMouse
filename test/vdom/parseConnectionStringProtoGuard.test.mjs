import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

function loadParseConnectionString() {
	const source = fs.readFileSync('demo/public/pm/main.js', 'utf8');
	const start = source.indexOf('function parseConnectionString(');
	const end = source.indexOf('\nfunction loadConnectionConfig(', start);
	assert.ok(start !== -1 && end !== -1, 'parseConnectionString not found');
	const fnSource = source.slice(start, end);
	const DEFAULT_PROXY_PORTS = {
		socks5: 1080,
		socks4: 1080,
		socks4a: 1080,
		http: 8080,
		https: 8443,
	};
	return new Function(
		'DEFAULT_PROXY_PORTS',
		`${fnSource}\nreturn parseConnectionString;`,
	)(DEFAULT_PROXY_PORTS);
}

test('parseConnectionString rejects prototype-key URL schemes', () => {
	const parseConnectionString = loadParseConnectionString();
	assert.deepEqual(parseConnectionString('constructor://example.com'), {
		mode: 'direct',
	});
	assert.deepEqual(parseConnectionString('tostring://example.com'), {
		mode: 'direct',
	});
	assert.deepEqual(parseConnectionString('valueof://example.com'), {
		mode: 'direct',
	});
	assert.deepEqual(parseConnectionString('socks5://user:pass@127.0.0.1:9050'), {
		mode: 'proxy',
		type: 'socks5',
		host: '127.0.0.1',
		port: 9050,
		username: 'user',
		password: 'pass',
	});
});
