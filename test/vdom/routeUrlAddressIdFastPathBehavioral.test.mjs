import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function loadAddressId() {
	const src = readFileSync(`${rootDir}/src/routeURL.ts`, 'utf8');
	const segStart = src.indexOf('const isSegmentChar =');
	assert.ok(segStart > 0, 'isSegmentChar not found');
	const segEnd = src.indexOf(';', segStart);
	const fnStart = src.indexOf('function addressId(');
	assert.ok(fnStart > 0, 'addressId not found');
	const fnEnd = src.indexOf('\n}', fnStart);
	const js = ts.transpileModule(
		`${src.slice(segStart, segEnd + 1)}\n${src.slice(fnStart, fnEnd + 2)}`,
		{
			compilerOptions: {
				module: ts.ModuleKind.CommonJS,
				target: ts.ScriptTarget.ES2022,
			},
		},
	).outputText;
	return new Function(`${js}; return addressId;`)();
}

function referenceAddressId(own, scope, isSegmentChar) {
	let path;
	try {
		path = new URL(own, scope).pathname;
	} catch {
		return null;
	}
	const scopePath = new URL(scope).pathname;
	if (!path.startsWith(scopePath)) return null;
	const slash = path.length - 1;
	if (slash <= scopePath.length || path.charCodeAt(slash) !== 47) return null;
	for (let i = scopePath.length; i < slash; i++) {
		if (!isSegmentChar(path.charCodeAt(i))) return null;
	}
	return path.slice(scopePath.length, slash);
}

test('routeURL addressId fast path matches URL-based reference across canonical and edge cases', () => {
	const addressId = loadAddressId();
	const isSegmentChar = (c) =>
		(c >= 97 && c <= 122) ||
		(c >= 65 && c <= 90) ||
		(c >= 48 && c <= 57) ||
		c === 95 ||
		c === 45;

	const cases = [
		['https://proxy.example/stomp/abc123/', 'https://proxy.example/stomp/'],
		['https://proxy.example/stomp/A_b-9/', 'https://proxy.example/stomp/'],
		['https://proxy.example/stomp/', 'https://proxy.example/stomp/'],
		['https://proxy.example/stomp/abc123', 'https://proxy.example/stomp/'],
		['https://proxy.example/stomp/a/b/', 'https://proxy.example/stomp/'],
		['https://proxy.example/stomp/a.b/', 'https://proxy.example/stomp/'],
		['https://proxy.example/stomp/a%20b/', 'https://proxy.example/stomp/'],
		['https://proxy.example/stomp/a\\b/', 'https://proxy.example/stomp/'],
		['https://proxy.example/stomp/a?x=/', 'https://proxy.example/stomp/'],
		['https://proxy.example/stomp/a#x/', 'https://proxy.example/stomp/'],
		['/stomp/rel_id/', 'https://proxy.example/stomp/'],
		['https://proxy.example/stomp/abc/', 'https://proxy.example/stomp/?q=1'],
		['https://proxy.example/stomp/abc/', 'https://proxy.example/stomp/#h'],
		['https://proxy.example/stomp/abc/', 'https://proxy.example/stomp'],
		['http://[::1', 'https://proxy.example/stomp/'],
	];

	for (const [own, scope] of cases) {
		assert.equal(
			addressId(own, scope),
			referenceAddressId(own, scope, isSegmentChar),
			`mismatch for own=${own} scope=${scope}`,
		);
	}
});
