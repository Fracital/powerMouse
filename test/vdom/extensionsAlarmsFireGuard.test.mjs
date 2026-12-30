import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

describe('extensions alarms fire re-entrancy guard', () => {
	it('api.ts checks alarms.get(name) === alarm after onAlarm dispatch', () => {
		const src = read('src/extensions/runtime/api.ts');
		const idx = src.indexOf(
			"ctx.event('alarms.onAlarm').dispatch([info(alarm)]);",
		);
		assert.notEqual(idx, -1, 'missing alarms.onAlarm dispatch');
		const body = src.slice(idx, idx + 220);
		assert.match(body, /if\s*\(alarms\.get\(name\)\s*!==\s*alarm\)\s*return;/);
	});
});
