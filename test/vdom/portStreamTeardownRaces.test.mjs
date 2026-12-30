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

test('jarServer guards postMessage and drops dead worker ports', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/transport/jarServer.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'export function jarChanged(', 1200);
	assert.match(body, /try\s*\{\s*port\.postMessage\(msg\);\s*\}\s*catch/);
	assert.match(body, /ports\.splice\(i,\s*1\)/);
	assert.match(
		body,
		/try\s*\{\s*port\.postMessage\(\{\s*jar:\s*data\.jar,\s*result/,
	);
	assert.match(
		body,
		/try\s*\{\s*port\.postMessage\(\{\s*jar:\s*data\.jar,\s*error/,
	);
});

test('bodyPort guards controller enqueue/close/error against closed streams', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/transport/bodyPort.ts'),
		'utf8',
	);
	const body = sliceAfter(source, "if (data.type === 'data')", 1000);
	assert.match(body, /try\s*\{[\s\S]*controller\.enqueue\(/);
	assert.match(body, /try\s*\{\s*controller\.close\(\);\s*\}\s*catch/);
	assert.match(
		body,
		/try\s*\{\s*controller\.error\(data\.error\);\s*\}\s*catch/,
	);
});

test('bodyPort guards fallback error postToPort against closed ports', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/transport/bodyPort.ts'),
		'utf8',
	);
	const body = sliceAfter(
		source,
		'// an error the structured clone cannot carry',
		260,
	);
	assert.match(
		body,
		/try\s*\{\s*postToPort\(port,\s*\{[\s\S]*?satisfies BodyMessage\);\s*\}\s*catch\s*\{/,
	);
});
