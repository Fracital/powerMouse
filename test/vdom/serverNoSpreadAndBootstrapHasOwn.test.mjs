import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('server files avoid unbounded push spreads and guard edgeBundle for..in loops', () => {
	assert.doesNotMatch(
		fs.readFileSync('src/server/dnr.ts', 'utf8'),
		/warnings\.push\(\.\.\.result\.warnings\)/,
	);
	assert.doesNotMatch(
		fs.readFileSync('src/server/contentPolicies.ts', 'utf8'),
		/policies\.push\(\.\.\.parsePolicies/,
	);
	assert.doesNotMatch(
		fs.readFileSync('src/server/extensions/worldSource.ts', 'utf8'),
		/locals\.push\(\.\.\.pairs\)/,
	);
	const regSrc = fs.readFileSync('src/server/extensions/registry.ts', 'utf8');
	assert.doesNotMatch(regSrc, /loaded\.registered\.push\(\.\.\.added\)/);
	assert.doesNotMatch(regSrc, /loaded\.userScripts\.push\(\.\.\.added\)/);

	const edgeSrc = fs.readFileSync('src/server/edgeBundle.ts', 'utf8');
	assert.match(edgeSrc, /if\(!h\.call\(d\.g,k\)\|\|k==='__proto__'/);
	assert.match(edgeSrc, /if\(!h\.call\(d\.l,k\)\)continue;/);
	assert.match(edgeSrc, /if\(!h\.call\(d\.s,k\)\)continue;/);
});
