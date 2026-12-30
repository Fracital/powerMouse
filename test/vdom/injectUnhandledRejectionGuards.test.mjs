import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('deviceGrants and calledFrames attach catch handlers to fire-and-forget async calls', () => {
	const grants = fs.readFileSync('src/inject/deviceGrants.ts', 'utf8');
	assert.doesNotMatch(grants, /void refresh\(\);/);
	assert.match(grants, /void refresh\(\)\.catch\(\(\) => \{\}\);/);

	const frames = fs.readFileSync('src/inject/dom/calledFrames.ts', 'utf8');
	assert.doesNotMatch(frames, /void call\(element, kid, win\);/);
	assert.match(
		frames,
		/void call\(element, kid, win\)\.catch\(\(\) => \{\}\);/,
	);
	assert.doesNotMatch(frames, /void told\(element, kid, port, what\);/);
	assert.match(
		frames,
		/void told\(element, kid, port, what\)\.catch\(\(\) => \{\}\);/,
	);
});
