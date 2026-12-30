import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const controllerIndex = fs.readFileSync('src/controller/index.ts', 'utf8');
const stompDriver = fs.readFileSync('src/cli/stompDriver.ts', 'utf8');
const stompCli = fs.readFileSync('src/cli/stomp.ts', 'utf8');

test('controller, stompDriver, and stomp CLI guard JSON.parse results against null/primitives', () => {
	assert.ok(
		controllerIndex.includes(
			"f &&\n\t\t\t\t\t\t\t\t\t\t\t\t\ttypeof f === 'object' &&\n\t\t\t\t\t\t\t\t\t\t\t\t\tf.action?.type === 'style'",
		),
		'expected object guard on procedural JSON.parse in controller/index.ts',
	);
	assert.ok(
		stompDriver.includes(
			"if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {",
		),
		'expected object guard on JSON.parse(line) in stompDriver.ts',
	);
	assert.ok(
		stompCli.includes(
			"parsed &&\n\t\t\t\t\t\t\ttypeof parsed === 'object' &&\n\t\t\t\t\t\t\tparsed.name === '@sysce/stomp'",
		),
		'expected object guard on JSON.parse(raw) in stomp.ts',
	);
});
