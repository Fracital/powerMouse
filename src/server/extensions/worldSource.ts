// What an isolated world runs (docs/extensions.md "Isolated worlds"): an
// ISOLATED script's source as the world evaluates it, and an extension
// module a world imports as a description the world's loader links
// (src/extensions/runtime/world/modules.ts). The world's realm has no
// module loader of its own, so `import()` is the world's `$world$import`,
// `import.meta` its `$world$meta`, and a module's static imports and
// exports are taken out of its body into the description. Read with a
// tokenizer of JavaScript's lexical grammar (strings, templates, comments,
// regular expressions told from division by the token before), which is
// all these need: imports and exports are statements of a module's top
// level, which tokens alone tell.

interface Token {
	/** n: a name, s: a string, t: a template's part, p: a punctuator, o: other */
	kind: 'n' | 's' | 't' | 'p' | 'o';
	text: string;
	start: number;
	end: number;
	/** a line break before it */
	line: boolean;
}

const WS_TEST_RE = /\s/;
const WS_GLOBAL_RE = /\s/g;

/** the names after which a `/` starts a regular expression */
const isBeforeExpression = (text: string): boolean => {
	switch (text.length) {
		case 2:
			return text === 'in' || text === 'of' || text === 'do';
		case 3:
			return text === 'new';
		case 4:
			return text === 'void' || text === 'case' || text === 'else';
		case 5:
			return text === 'throw' || text === 'yield' || text === 'await';
		case 6:
			return text === 'return' || text === 'typeof' || text === 'delete';
		case 7:
			return text === 'default';
		case 10:
			return text === 'instanceof';
		default:
			return false;
	}
};

const PUNCTUATORS = [
	'>>>=',
	'...',
	'===',
	'!==',
	'**=',
	'<<=',
	'>>=',
	'>>>',
	'&&=',
	'||=',
	'??=',
	'=>',
	'==',
	'!=',
	'<=',
	'>=',
	'&&',
	'||',
	'??',
	'?.',
	'++',
	'--',
	'+=',
	'-=',
	'*=',
	'/=',
	'%=',
	'&=',
	'|=',
	'^=',
	'**',
	'<<',
	'>>',
];

const PUNCT_BY_FIRST: (string[] | null)[] = Array.from(
	{ length: 128 },
	() => null,
);
for (let i = 0; i < PUNCTUATORS.length; i++) {
	const p = PUNCTUATORS[i];
	const c = p.charCodeAt(0);
	let group = PUNCT_BY_FIRST[c];
	if (!group) {
		group = [];
		PUNCT_BY_FIRST[c] = group;
	}
	group.push(p);
}
const ASCII_CHAR: string[] = new Array(128);
for (let i = 0; i < 128; i++) ASCII_CHAR[i] = String.fromCharCode(i);
const ID_START_ASCII = new Uint8Array(128);
const ID_PART_ASCII = new Uint8Array(128);
for (let c = 65; c <= 90; c++) {
	ID_START_ASCII[c] = 1;
	ID_PART_ASCII[c] = 1;
}
for (let c = 97; c <= 122; c++) {
	ID_START_ASCII[c] = 1;
	ID_PART_ASCII[c] = 1;
}
for (let c = 48; c <= 57; c++) ID_PART_ASCII[c] = 1;
ID_START_ASCII[95] = ID_START_ASCII[36] = ID_START_ASCII[92] = 1;
ID_PART_ASCII[95] = ID_PART_ASCII[36] = ID_PART_ASCII[92] = 1;

const ID_START_RE = /[\p{ID_Start}$_\\]/u;
const ID_PART_RE = /[\p{ID_Continue}$\\\u200c\u200d]/u;
const WS_RE = /\s/;
const keepLineBreaks = (text: string): string => {
	let out = '';
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) out += text[i];
	}
	return out;
};

const isLineBreak = (code: number) =>
	code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
const isDigit = (code: number) => code >= 48 && code <= 57;

/** the tokens of `source` (comments and white space are none) */
export function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let tLen = 0;
	/** the brace depths a template's substitution opened at */
	const templates: number[] = [];
	/** whether each open paren started a control-flow condition (if/while/for/with) */
	const parens: boolean[] = [];
	/** whether each open brace started a block (true) or an expression (false) */
	const braceBlocks: boolean[] = [];
	let lastCloseAllowsRe = false;
	let braces = 0;
	let at = 0;
	let line = false;
	const length = source.length;
	while (at < length) {
		const code = source.charCodeAt(at);
		const start = at;
		if (code === 32 || code === 9 || code === 11 || code === 12) {
			at++;
			continue;
		}
		if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) {
			line = true;
			at++;
			continue;
		}
		if (code >= 128 && WS_RE.test(source[at])) {
			at++;
			continue;
		}
		if (code < 128 && ID_START_ASCII[code]) {
			at++;
			while (at < length) {
				const c = source.charCodeAt(at);
				if (c < 128) {
					if (!ID_PART_ASCII[c]) break;
				} else if (!ID_PART_RE.test(source[at])) {
					break;
				}
				at++;
			}
			tokens[tLen++] = {
				kind: 'n',
				text: source.slice(start, at),
				start,
				end: at,
				line,
			};
			line = false;
			continue;
		}
		if (code >= 48 && code <= 57) {
			at++;
			while (at < length) {
				const c = source.charCodeAt(at);
				if (c >= 128 || (!ID_PART_ASCII[c] && c !== 46)) break;
				if (c === 101 || c === 69) {
					const sign = source.charCodeAt(at + 1);
					if (sign === 43 || sign === 45) at++;
				}
				at++;
			}
			tokens[tLen++] = {
				kind: 'o',
				text: source.slice(start, at),
				start,
				end: at,
				line,
			};
			line = false;
			continue;
		}
		if (code === 47) {
			const c1 = source.charCodeAt(at + 1);
			if (c1 === 47) {
				at += 2;
				while (at < length && !isLineBreak(source.charCodeAt(at))) at++;
				continue;
			}
			if (c1 === 42) {
				at += 2;
				while (at < length) {
					const c = source.charCodeAt(at);
					if (c === 42 && source.charCodeAt(at + 1) === 47) {
						at += 2;
						break;
					}
					if (!line && isLineBreak(c)) line = true;
					at++;
				}
				continue;
			}
			let allowRe = true;
			if (tLen > 0) {
				const last = tokens[tLen - 1];
				const lk = last.kind;
				if (lk === 'n') allowRe = isBeforeExpression(last.text);
				else if (lk === 't') allowRe = last.text.endsWith('${');
				else if (lk === 'p') {
					const lt = last.text;
					if (lt === ')' || lt === '}') allowRe = lastCloseAllowsRe;
					else allowRe = lt !== ']';
				} else allowRe = false;
			}
			if (allowRe) {
				let klass = false;
				for (at++; at < length; at++) {
					const next = source.charCodeAt(at);
					if (next === 92) at++;
					else if (next === 91) klass = true;
					else if (next === 93) klass = false;
					else if (next === 47 && !klass) {
						at++;
						break;
					} else if (isLineBreak(next)) break;
				}
				while (at < length) {
					const c = source.charCodeAt(at);
					if (c < 128) {
						if (!ID_PART_ASCII[c]) break;
					} else if (!ID_PART_RE.test(source[at])) {
						break;
					}
					at++;
				}
				tokens[tLen++] = {
					kind: 'o',
					text: source.slice(start, at),
					start,
					end: at,
					line,
				};
				line = false;
				continue;
			}
		}
		if (code === 34 || code === 39) {
			for (at++; at < length; at++) {
				const c = source.charCodeAt(at);
				if (c === 92) at++;
				else if (c === code) {
					at++;
					break;
				}
			}
			tokens[tLen++] = {
				kind: 's',
				text: source.slice(start, at),
				start,
				end: at,
				line,
			};
			line = false;
			continue;
		}
		if (
			code === 96 ||
			(code === 125 &&
				templates.length &&
				templates[templates.length - 1] === braces - 1)
		) {
			if (code === 125) {
				templates.pop();
				braces--;
			}
			for (at++; at < length; at++) {
				const c = source.charCodeAt(at);
				if (c === 92) at++;
				else if (c === 96) {
					at++;
					break;
				} else if (c === 36 && source.charCodeAt(at + 1) === 123) {
					at += 2;
					templates.push(braces);
					braces++;
					break;
				}
			}
			tokens[tLen++] = {
				kind: 't',
				text: source.slice(start, at),
				start,
				end: at,
				line,
			};
			line = false;
			continue;
		}
		if ((code >= 128 && ID_START_RE.test(source[at])) || code === 35) {
			at++;
			while (at < length) {
				const c = source.charCodeAt(at);
				if (c < 128) {
					if (!ID_PART_ASCII[c]) break;
				} else if (!ID_PART_RE.test(source[at])) {
					break;
				}
				at++;
			}
			tokens[tLen++] = {
				kind: 'n',
				text: source.slice(start, at),
				start,
				end: at,
				line,
			};
			line = false;
			continue;
		}
		if (code === 46 && isDigit(source.charCodeAt(at + 1))) {
			at++;
			while (at < length) {
				const c = source.charCodeAt(at);
				if (c >= 128 || (!ID_PART_ASCII[c] && c !== 46)) break;
				if (c === 101 || c === 69) {
					const sign = source.charCodeAt(at + 1);
					if (sign === 43 || sign === 45) at++;
				}
				at++;
			}
			tokens[tLen++] = {
				kind: 'o',
				text: source.slice(start, at),
				start,
				end: at,
				line,
			};
			line = false;
			continue;
		}
		if (
			code === 63 &&
			source.charCodeAt(at + 1) === 46 &&
			isDigit(source.charCodeAt(at + 2))
		) {
			at++;
			tokens[tLen++] = {
				kind: 'p',
				text: '?',
				start,
				end: at,
				line,
			};
			line = false;
			continue;
		}
		let step = 1;
		const group = code < 128 ? PUNCT_BY_FIRST[code] : null;
		if (group !== null) {
			for (let i = 0; i < group.length; i++) {
				const candidate = group[i];
				if (source.startsWith(candidate, at)) {
					step = candidate.length;
					break;
				}
			}
		}
		at += step;
		if (code === 40) {
			let isCond = false;
			if (tLen > 0) {
				const prev = tokens[tLen - 1];
				if (prev.kind === 'n') {
					const pt = prev.text;
					if (pt === 'if' || pt === 'while' || pt === 'for' || pt === 'with') {
						const before = tLen > 1 ? tokens[tLen - 2] : undefined;
						isCond =
							!before ||
							before.kind !== 'p' ||
							(before.text !== '.' && before.text !== '?.');
					} else if (
						pt === 'await' &&
						tLen > 1 &&
						tokens[tLen - 2].kind === 'n' &&
						tokens[tLen - 2].text === 'for'
					) {
						const before = tLen > 2 ? tokens[tLen - 3] : undefined;
						isCond =
							!before ||
							before.kind !== 'p' ||
							(before.text !== '.' && before.text !== '?.');
					}
				}
			}
			parens.push(isCond);
		} else if (code === 41) {
			lastCloseAllowsRe = parens.pop() ?? false;
		} else if (code === 123) {
			let isBlock = true;
			if (tLen > 0) {
				const prev = tokens[tLen - 1];
				if (prev.kind === 'n') {
					isBlock =
						prev.text === 'else' ||
						prev.text === 'do' ||
						!isBeforeExpression(prev.text);
				} else if (prev.kind === 't') {
					isBlock = false;
				} else if (prev.kind === 'p') {
					const pt = prev.text;
					isBlock =
						pt === ';' ||
						pt === '{' ||
						pt === '}' ||
						pt === ')' ||
						pt === '=>';
					if (
						!isBlock &&
						pt === ':' &&
						tLen >= 2 &&
						tokens[tLen - 2].kind === 'n'
					) {
						let idx = tLen - 3;
						while (
							idx >= 1 &&
							tokens[idx].kind === 'p' &&
							tokens[idx].text === ':' &&
							tokens[idx - 1].kind === 'n'
						) {
							idx -= 2;
						}
						const beforeLabel = idx >= 0 ? tokens[idx] : undefined;
						isBlock =
							!beforeLabel ||
							(beforeLabel.kind === 'p' &&
								(beforeLabel.text === ';' ||
									beforeLabel.text === '}' ||
									(beforeLabel.text === '{' &&
										braceBlocks.length > 0 &&
										braceBlocks[braceBlocks.length - 1])));
					}
				}
			}
			braceBlocks.push(isBlock);
			braces++;
		} else if (code === 125) {
			lastCloseAllowsRe = braceBlocks.pop() ?? true;
			braces--;
		}
		tokens[tLen++] = {
			kind: 'p',
			text:
				step === 1 && code < 128 ? ASCII_CHAR[code] : source.slice(start, at),
			start,
			end: at,
			line,
		};
		line = false;
	}
	return tokens;
}

/** edits of a source: ranges replaced by text */
type Edit = [start: number, end: number, text: string];

function applyEdits(source: string, edits: Edit[]): string {
	const n = edits.length;
	if (!n) return source;
	if (n === 1) {
		const e = edits[0];
		return source.slice(0, e[0]) + e[2] + source.slice(e[1]);
	}
	let sorted = true;
	let prevStart = edits[0][0];
	for (let i = 1; i < n; i++) {
		const curStart = edits[i][0];
		if (curStart < prevStart) {
			sorted = false;
			break;
		}
		prevStart = curStart;
	}
	if (!sorted) edits.sort((a, b) => a[0] - b[0]);
	let out = '';
	let at = 0;
	for (let i = 0; i < n; i++) {
		const e = edits[i];
		out += source.slice(at, e[0]) + e[2];
		at = e[1];
	}
	return out + source.slice(at);
}

/** a range blanked: its line breaks kept, so the code's lines stay where they were */
const blank = (source: string, start: number, end: number) =>
	keepLineBreaks(source.slice(start, end));

/** whether the name at `index` is the `import` of an `import(...)` call or of `import.meta` */
function importAt(tokens: Token[], index: number): 'call' | 'meta' | null {
	const token = tokens[index];
	if (token.kind !== 'n' || token.text !== 'import') return null;
	const before = tokens[index - 1];
	// (a member named so, `a.import(`, or a method, `import() {`)
	if (
		before &&
		before.kind === 'p' &&
		(before.text === '.' || before.text === '?.')
	)
		return null;
	const next = tokens[index + 1];
	if (next?.text === '.' && tokens[index + 2]?.text === 'meta') return 'meta';
	if (next?.text !== '(') return null;
	let depth = 0;
	for (let at = index + 1; at < tokens.length; at++) {
		const text = tokens[at].kind === 'p' ? tokens[at].text : '';
		if (text === '(') depth++;
		else if (text === ')' && --depth === 0)
			return tokens[at + 1]?.text === '{' ? null : 'call';
	}
	return 'call';
}

const IMPORT_CALL_RE = /\bimport\s*(?:\(|\/[/*])/;
const MODULE_KW_RE = /\b(?:import|export)\b/;

/** an ISOLATED script's source as its world runs it: its `import()` the world's */
export function worldScript(source: string): string {
	if (!IMPORT_CALL_RE.test(source)) return source;
	const tokens = tokenize(source);
	const edits: Edit[] = [];
	for (let index = 0; index < tokens.length; index++)
		if (importAt(tokens, index) === 'call') {
			const token = tokens[index];
			edits.push([token.start, token.end, '$world$import']);
		}
	return applyEdits(source, edits);
}

function escapeSingleQuotedInner(inner: string): string {
	let out = '';
	let from = 0;
	for (let i = 0; i < inner.length; i++) {
		const code = inner.charCodeAt(i);
		if (code === 34) {
			out += `${inner.slice(from, i)}\\"`;
			from = i + 1;
		} else if (code === 92 && inner.charCodeAt(i + 1) === 39) {
			out += `${inner.slice(from, i)}'`;
			from = i + 2;
			i++;
		}
	}
	return from === 0 ? inner : out + inner.slice(from);
}

/** what a string token says */
function stringValue(token: Token): string {
	try {
		if (token.text[0] !== "'") return JSON.parse(token.text);
		return JSON.parse(`"${escapeSingleQuotedInner(token.text.slice(1, -1))}"`);
	} catch (error) {
		return token.text.slice(1, -1);
	}
}

/** a binding's name or a string's (`export { a as "b c" }`) */
const nameOf = (token: Token) =>
	token.kind === 's' ? stringValue(token) : token.text;

/**
 * An extension's module as the world's loader links it: a description
 * whose `i` are its static imports' specifiers, `b` its imported bindings,
 * `r` its re-exports, and `f` its body as a function of the world's
 * globals, which defines its exports, stops, then runs on
 * (src/extensions/runtime/world/modules.ts)
 */
const MODULE_PARAMETERS =
	'chrome, window, self, globalThis, document, location, top, parent, frames, $world$import, $world$meta, $world$export, $world$scope';

function formatSourceURL(url: string): string {
	return WS_TEST_RE.test(url) ? url.replace(WS_GLOBAL_RE, '%20') : url;
}

export function worldModule(source: string, url: string): string {
	if (!MODULE_KW_RE.test(source)) {
		const run = `return async function* () { 'use strict'; $world$export({  }); yield;\n${source}\n};`;
		return `({ i: [], b: [], r: [], f: (function (${MODULE_PARAMETERS}) { ${run} }) })\n//# sourceURL=${formatSourceURL(url)}`;
	}
	const tokens = tokenize(source);
	const specifiers: string[] = [];
	const bindings: [number, string, string][] = [];
	const reexports: [number, string, string | null][] = [];
	/** exported name -> the local binding */
	const exports = new Map<string, string>();
	const edits: Edit[] = [];
	const dependency = (specifier: string) => {
		const known = specifiers.indexOf(specifier);
		if (known >= 0) return known;
		specifiers.push(specifier);
		return specifiers.length - 1;
	};
	let depth = 0;
	let index = 0;
	/** the end of the statement whose tokens start at `from` (its `;`, or where a line break ends it) */
	const statementEnd = (from: number): number => {
		let level = 0;
		for (let at = from; at < tokens.length; at++) {
			const token = tokens[at];
			const text = token.kind === 'p' ? token.text : '';
			if (text === '(' || text === '[' || text === '{') level++;
			else if (text === ')' || text === ']' || text === '}') {
				if (level === 0) return at - 1;
				level--;
			} else if (text === ';' && level === 0) return at;
			else if (level === 0 && at > from && token.line) {
				const last = tokens[at - 1];
				const ends =
					last.kind === 's' ||
					last.kind === 'o' ||
					(last.kind === 't' && last.text.endsWith('`')) ||
					(last.kind === 'n' && !isBeforeExpression(last.text)) ||
					(last.kind === 'p' &&
						(last.text === ')' || last.text === ']' || last.text === '}'));
				const text = token.text;
				const continues =
					token.kind === 'p' &&
					text !== '{' &&
					text !== '!' &&
					text !== '~' &&
					text !== '++' &&
					text !== '--' &&
					text !== '}';
				if (ends && !continues) return at - 1;
			}
		}
		return tokens.length - 1;
	};
	/** skip a `with { type: 'json' }` (or `assert`) after a specifier */
	const attributesEnd = (at: number): number => {
		const next = tokens[at + 1];
		if (
			next?.kind === 'n' &&
			(next.text === 'with' || next.text === 'assert') &&
			tokens[at + 2]?.text === '{'
		) {
			let level = 0;
			for (let end = at + 2; end < tokens.length; end++) {
				if (tokens[end].text === '{') level++;
				else if (tokens[end].text === '}' && --level === 0) return end;
			}
		}
		return at;
	};
	const remove = (from: number, to: number) => {
		const last =
			tokens[to + 1]?.text === ';' && tokens[to].text !== ';' ? to + 1 : to;
		edits.push([
			tokens[from].start,
			tokens[last].end,
			blank(source, tokens[from].start, tokens[last].end),
		]);
		return last;
	};
	/** `{ a, b as c, default as d }` from `open`: [name, alias] pairs, and the `}` */
	const braced = (open: number): [[string, string][], number] => {
		const pairs: [string, string][] = [];
		let at = open + 1;
		while (at < tokens.length && tokens[at].text !== '}') {
			const name = nameOf(tokens[at]);
			let alias = name;
			if (tokens[at + 1]?.text === 'as') {
				alias = nameOf(tokens[at + 2]);
				at += 2;
			}
			pairs.push([name, alias]);
			at++;
			if (tokens[at]?.text === ',') at++;
		}
		return [pairs, at];
	};
	/** the names a declaration's binding pattern declares, from `at` to `end` */
	const declared = (from: number, end: number): string[] => {
		const names: string[] = [];
		const containers: string[] = [];
		let level = 0;
		let skipping = false;
		let skipLevel = 0;
		let computedLevel = -1;
		for (let at = from; at <= end; at++) {
			const token = tokens[at];
			const text = token.kind === 'p' ? token.text : '';
			if (text === '(' || text === '[' || text === '{') {
				if (
					text === '[' &&
					computedLevel === -1 &&
					containers[containers.length - 1] === '{'
				) {
					const prev = tokens[at - 1];
					if (prev?.kind === 'p' && (prev.text === '{' || prev.text === ','))
						computedLevel = level + 1;
				}
				containers.push(text);
				level++;
				continue;
			}
			if (text === ')' || text === ']' || text === '}') {
				containers.pop();
				level--;
				if (computedLevel !== -1 && level < computedLevel) computedLevel = -1;
				if (skipping && level < skipLevel) skipping = false;
				continue;
			}
			if (computedLevel !== -1) continue;
			if (skipping) {
				if (text === ',' && level === skipLevel) skipping = false;
				continue;
			}
			if (text === '=') {
				skipping = true;
				skipLevel = level;
				continue;
			}
			if (token.kind === 'n' && tokens[at + 1]?.text !== ':') {
				const before = tokens[at - 1];
				if (
					before?.text === '...' ||
					!before ||
					before.kind === 'p' ||
					before.kind === 'n'
				)
					names.push(token.text);
			}
		}
		return names;
	};
	for (; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.kind === 'p') {
			if (token.text === '{' || token.text === '(' || token.text === '[')
				depth++;
			else if (token.text === '}' || token.text === ')' || token.text === ']')
				depth--;
			continue;
		}
		if (token.kind === 't') {
			// a template's substitution opens a level its next part closes
			if (token.text.endsWith('${')) depth++;
			if (!token.text.startsWith('`')) depth--;
			continue;
		}
		if (token.kind !== 'n') continue;
		const use = importAt(tokens, index);
		if (use === 'call') {
			edits.push([token.start, token.end, '$world$import']);
			continue;
		}
		if (use === 'meta') {
			edits.push([token.start, tokens[index + 2].end, '$world$meta']);
			index += 2;
			continue;
		}
		const before = tokens[index - 1];
		// (a declaration is all an `import` or `export` of the top level can
		// be, but a member's name)
		if (
			depth !== 0 ||
			(before?.kind === 'p' && (before.text === '.' || before.text === '?.'))
		)
			continue;
		if (token.text === 'import') {
			const next = tokens[index + 1];
			if (!next) continue;
			if (next.kind === 's') {
				dependency(stringValue(next));
				index = remove(index, attributesEnd(index + 1));
				continue;
			}
			// import a, { b as c }, * as d from 'x'
			let at = index + 1;
			const locals: [string, string][] = [];
			while (at < tokens.length && tokens[at].text !== 'from') {
				const part = tokens[at];
				if (part.text === '{') {
					const [pairs, close] = braced(at);
					for (const pair of pairs) locals.push(pair);
					at = close + 1;
				} else if (part.text === '*') {
					locals.push(['*', tokens[at + 2].text]);
					at += 3;
				} else if (part.text === ',') at++;
				else {
					locals.push(['default', part.text]);
					at++;
				}
			}
			const from = tokens[at + 1];
			if (!from || from.kind !== 's') continue;
			const dep = dependency(stringValue(from));
			for (let i = 0; i < locals.length; i++) {
				const l = locals[i];
				bindings.push([dep, l[0], l[1]]);
			}
			index = remove(index, attributesEnd(at + 1));
			continue;
		}
		if (token.text !== 'export') continue;
		const next = tokens[index + 1];
		if (!next) continue;
		if (next.text === '*') {
			// export * from 'x', export * as y from 'x'
			let at = index + 2;
			let exported: string | null = null;
			if (tokens[at]?.text === 'as') {
				exported = nameOf(tokens[at + 1]);
				at += 2;
			}
			const from = tokens[at + 1];
			if (!from || from.kind !== 's') continue;
			reexports.push([dependency(stringValue(from)), '*', exported]);
			index = remove(index, attributesEnd(at + 1));
			continue;
		}
		if (next.text === '{') {
			const [pairs, close] = braced(index + 1);
			if (tokens[close + 1]?.text === 'from') {
				const dep = dependency(stringValue(tokens[close + 2]));
				for (let i = 0; i < pairs.length; i++) {
					const p = pairs[i];
					reexports.push([dep, p[0], p[1]]);
				}
				index = remove(index, attributesEnd(close + 2));
			} else {
				for (let i = 0; i < pairs.length; i++) {
					const p = pairs[i];
					exports.set(p[1], p[0]);
				}
				index = remove(index, close);
			}
			continue;
		}
		if (next.text === 'default') {
			const what = tokens[index + 2];
			const isAsync =
				what?.text === 'async' &&
				tokens[index + 3]?.text === 'function' &&
				!tokens[index + 3].line;
			const declaration = isAsync ? tokens[index + 3] : what;
			if (
				declaration &&
				(declaration.text === 'function' || declaration.text === 'class')
			) {
				let at = (isAsync ? index + 3 : index + 2) + 1;
				if (tokens[at]?.text === '*') at++;
				const named =
					tokens[at]?.kind === 'n' && tokens[at].text !== 'extends'
						? tokens[at].text
						: null;
				if (named) {
					exports.set('default', named);
					edits.push([token.start, next.end, '']);
				} else if (declaration.text === 'function') {
					// (an anonymous one is still hoisted, as a declaration is)
					exports.set('default', '$world$default');
					edits.push([token.start, next.end, '']);
					edits.push([
						tokens[at - 1].end,
						tokens[at - 1].end,
						' $world$default',
					]);
				} else {
					exports.set('default', '$world$default');
					edits.push([token.start, next.end, 'const $world$default =']);
				}
				index += 1;
				continue;
			}
			exports.set('default', '$world$default');
			edits.push([token.start, next.end, 'const $world$default =']);
			index += 1;
			continue;
		}
		if (
			next.text === 'function' ||
			next.text === 'class' ||
			(next.text === 'async' && tokens[index + 2]?.text === 'function')
		) {
			let at = index + (next.text === 'async' ? 3 : 2);
			if (tokens[at]?.text === '*') at++;
			exports.set(tokens[at].text, tokens[at].text);
			edits.push([token.start, token.end, '']);
			continue;
		}
		if (next.text === 'const' || next.text === 'let' || next.text === 'var') {
			const end = statementEnd(index + 2);
			for (const name of declared(index + 2, end)) exports.set(name, name);
			edits.push([token.start, token.end, '']);
			continue;
		}
	}
	const body = applyEdits(source, edits);
	const quoteJsonString = (s: string): string => {
		for (let i = 0; i < s.length; i++) {
			const c = s.charCodeAt(i);
			if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff))
				return JSON.stringify(s);
		}
		return `"${s}"`;
	};
	let getters = '';
	for (const [exported, local] of exports) {
		if (getters) getters += ', ';
		getters += `${quoteJsonString(exported)}: () => ${local}`;
	}
	const head = `$world$export({ ${getters} }); yield;`;
	const run = `return async function* () { 'use strict'; ${head}\n${body}\n};`;
	const fn = bindings.length
		? `(function (${MODULE_PARAMETERS}) { with ($world$scope) { ${run} } })`
		: `(function (${MODULE_PARAMETERS}) { ${run} })`;
	let specs = '[';
	for (let i = 0; i < specifiers.length; i++) {
		if (i > 0) specs += ',';
		specs += quoteJsonString(specifiers[i]);
	}
	specs += ']';
	return `({ i: ${specs}, b: ${JSON.stringify(bindings)}, r: ${JSON.stringify(reexports)}, f: ${fn} })\n//# sourceURL=${formatSourceURL(url)}`;
}
