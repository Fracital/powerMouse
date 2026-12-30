import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

function sliceAfter(source, marker, length) {
	const index = source.indexOf(marker);
	assert.notEqual(index, -1, `missing marker: ${marker}`);
	return source.slice(index, index + length);
}

test('controller/extensions.ts guards bus and bridge port.postMessage and drops dead bridges', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/controller/extensions.ts'),
		'utf8',
	);
	const body = sliceAfter(source, '#post(ext: HubExtension,', 2500);
	assert.match(
		body,
		/try\s*\{\s*ext\.bus\?\.postMessage\(message\);\s*\}\s*catch\s*\{/,
	);
	assert.match(
		body,
		/try\s*\{\s*port\.postMessage\(\{\s*id,\s*m:\s*message\s*\}\);\s*\}\s*catch\s*\{\s*this\.#bridges\.delete\(port\);\s*\}/,
	);
	assert.match(
		body,
		/try\s*\{\s*port\.postMessage\(\{\s*open\s*\}\);\s*\}\s*catch\s*\{\s*this\.#bridges\.delete\(port\);\s*\}/,
	);
	assert.match(
		body,
		/try\s*\{\s*port\.postMessage\(\{\s*id,\s*m:\s*\{\s*t:\s*'roll'\s*\}\s*\}\);\s*\}\s*catch\s*\{\s*this\.#bridges\.delete\(port\);\s*break;\s*\}/,
	);
});

test('controller/justCallStomp.ts guards ping, call, and stop port.postMessage', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/controller/justCallStomp.ts'),
		'utf8',
	);
	const beatBody = sliceAfter(source, 'asked = performance.now();', 160);
	assert.match(
		beatBody,
		/try\s*\{\s*port\.postMessage\(\{\s*ping:\s*\+\+pings\s*\}\);\s*\}\s*catch\s*\{\s*gone\(\);\s*\}/,
	);
	const callBody = sliceAfter(
		source,
		"() => fail('The call page did not answer'),",
		200,
	);
	assert.match(
		callBody,
		/try\s*\{\s*port\.postMessage\(\{\s*call\s*\}\);\s*\}\s*catch\s*\{\s*fail\(/,
	);
	const stopBody = sliceAfter(source, 'pending?.cancel();', 160);
	assert.match(
		stopBody,
		/try\s*\{\s*this\.#port\?\.postMessage\(\{\s*stop:\s*true\s*\}\);\s*\}\s*catch\s*\{/,
	);
});
