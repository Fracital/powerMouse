// Scans HTML markup for real `<meta>` start tags while skipping comments,
// quoted attribute values, rawtext/RCDATA elements, `<plaintext>`, and inert
// `<template>` subtrees.
const asciiLower = (c: number): number => (c >= 65 && c <= 90 ? c | 32 : c);

const eqLower = (markup: string, start: number, word: string): boolean => {
	for (let k = 0; k < word.length; k++) {
		if (asciiLower(markup.charCodeAt(start + k)) !== word.charCodeAt(k)) {
			return false;
		}
	}
	return true;
};

const isTagEndOrWs = (c: number): boolean =>
	c === 62 ||
	c === 32 ||
	c === 9 ||
	c === 10 ||
	c === 12 ||
	c === 13 ||
	c === 47;

type TagKind = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12;

const CLOSE_NAMES: Record<2 | 3 | 4 | 5 | 6 | 7 | 8 | 9, string> = {
	2: 'style',
	3: 'script',
	4: 'title',
	5: 'textarea',
	6: 'xmp',
	7: 'iframe',
	8: 'noembed',
	9: 'noframes',
};

const matchTagName = (
	markup: string,
	start: number,
	end: number,
	stopAtBody: boolean,
): TagKind => {
	const nameLen = end - start;
	if (nameLen === 3) {
		return eqLower(markup, start, 'xmp') ? 6 : 0;
	}
	if (nameLen === 4) {
		if (eqLower(markup, start, 'meta')) return 1;
		if (stopAtBody && eqLower(markup, start, 'body')) return 12;
		return 0;
	}
	if (nameLen === 5) {
		if (eqLower(markup, start, 'style')) return 2;
		if (eqLower(markup, start, 'title')) return 4;
		return 0;
	}
	if (nameLen === 6) {
		if (eqLower(markup, start, 'script')) return 3;
		if (eqLower(markup, start, 'iframe')) return 7;
		return 0;
	}
	if (nameLen === 7) {
		return eqLower(markup, start, 'noembed') ? 8 : 0;
	}
	if (nameLen === 8) {
		if (eqLower(markup, start, 'textarea')) return 5;
		if (eqLower(markup, start, 'noframes')) return 9;
		if (eqLower(markup, start, 'template')) return 11;
		return 0;
	}
	if (nameLen === 9) {
		return eqLower(markup, start, 'plaintext') ? 10 : 0;
	}
	return 0;
};

const HAS_META_G = /<meta(?:\s|\/|>|$)/gi;

export function collectMetaTags(markup: string, stopAtBody = false): string[] {
	const tags: string[] = [];
	const len = markup.length;
	if (len === 0) return tags;
	let lastMeta = len - 1;
	if (!stopAtBody) {
		lastMeta = -1;
		HAS_META_G.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = HAS_META_G.exec(markup)) !== null) {
			lastMeta = m.index;
		}
		if (lastMeta === -1) return tags;
	}
	let i = 0;
	let templateDepth = 0;
	while (i <= lastMeta) {
		const lt = markup.indexOf('<', i);
		if (lt === -1 || lt > lastMeta) break;
		const c1 = markup.charCodeAt(lt + 1);
		if (c1 === 33) {
			if (
				markup.charCodeAt(lt + 2) === 45 &&
				markup.charCodeAt(lt + 3) === 45
			) {
				if (markup.charCodeAt(lt + 4) === 62) {
					i = lt + 5;
					continue;
				}
				if (
					markup.charCodeAt(lt + 4) === 45 &&
					markup.charCodeAt(lt + 5) === 62
				) {
					i = lt + 6;
					continue;
				}
				const end = markup.indexOf('-->', lt + 4);
				const bangEnd = markup.indexOf('--!>', lt + 4);
				if (end === -1 && bangEnd === -1) break;
				i =
					bangEnd !== -1 && (end === -1 || bangEnd < end)
						? bangEnd + 4
						: end + 3;
				continue;
			}
			i = lt + 1;
			continue;
		}
		if (c1 === 47) {
			if (templateDepth > 0) {
				const nameStart = lt + 2;
				const afterPos = nameStart + 8;
				if (
					afterPos <= len &&
					eqLower(markup, nameStart, 'template') &&
					(afterPos === len || isTagEndOrWs(markup.charCodeAt(afterPos)))
				) {
					templateDepth--;
					const closeEnd = markup.indexOf('>', afterPos);
					i = closeEnd === -1 ? len : closeEnd + 1;
					continue;
				}
			}
			i = lt + 1;
			continue;
		}
		if (!((c1 >= 65 && c1 <= 90) || (c1 >= 97 && c1 <= 122))) {
			i = lt + 1;
			continue;
		}
		let nameEnd = lt + 2;
		while (nameEnd < len) {
			const c = markup.charCodeAt(nameEnd);
			if (
				(c >= 65 && c <= 90) ||
				(c >= 97 && c <= 122) ||
				(c >= 48 && c <= 57) ||
				c === 45
			) {
				nameEnd++;
			} else {
				break;
			}
		}
		const tagKind = matchTagName(markup, lt + 1, nameEnd, stopAtBody);
		let j = nameEnd;
		let quote = 0;
		while (j < len) {
			const c = markup.charCodeAt(j);
			if (quote !== 0) {
				if (c === quote) quote = 0;
			} else if (c === 34 || c === 39) {
				quote = c;
			} else if (c === 62) {
				break;
			}
			j++;
		}
		if (j >= len) break;
		if (tagKind === 1) {
			if (templateDepth === 0) tags.push(markup.slice(lt, j + 1));
			i = j + 1;
			continue;
		}
		if (tagKind === 12) {
			if (templateDepth === 0) break;
			i = j + 1;
			continue;
		}
		if (tagKind === 10) {
			// HTML5 <plaintext> switches the tokenizer to PLAINTEXT until EOF.
			break;
		}
		if (tagKind === 11) {
			templateDepth++;
			i = j + 1;
			continue;
		}
		if (tagKind >= 2 && tagKind <= 9) {
			const closeName = CLOSE_NAMES[tagKind as 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9];
			const closeLen = closeName.length;
			let search = j + 1;
			let next = len;
			while (search < len) {
				const idx = markup.indexOf('</', search);
				if (idx === -1) break;
				const nameStart = idx + 2;
				const afterPos = nameStart + closeLen;
				if (
					afterPos <= len &&
					eqLower(markup, nameStart, closeName) &&
					isTagEndOrWs(markup.charCodeAt(afterPos))
				) {
					const closeEnd = markup.indexOf('>', afterPos);
					next = closeEnd === -1 ? len : closeEnd + 1;
					break;
				}
				search = nameStart;
			}
			i = next;
			continue;
		}
		i = j + 1;
	}
	return tags;
}

const isMetaWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

// Reads the first attribute matching lowercase `name` on a `<meta ...>` start
// tag without matching attribute-like text nested inside quoted values.
export function metaAttr(tag: string, name: string): string | null {
	const len = tag.length;
	let i = 5; // skip '<meta'
	while (i < len) {
		while (i < len && isMetaWs(tag.charCodeAt(i))) i++;
		if (i >= len || tag.charCodeAt(i) === 62) break;
		if (tag.charCodeAt(i) === 47) {
			i++;
			continue;
		}
		const nameStart = i;
		while (i < len) {
			const c = tag.charCodeAt(i);
			if (isMetaWs(c) || c === 61 || c === 62 || c === 47) break;
			i++;
		}
		const nameLen = i - nameStart;
		let isMatch = nameLen === name.length;
		if (isMatch) {
			for (let k = 0; k < nameLen; k++) {
				const c = tag.charCodeAt(nameStart + k);
				const lower = c >= 65 && c <= 90 ? c + 32 : c;
				if (lower !== name.charCodeAt(k)) {
					isMatch = false;
					break;
				}
			}
		}
		while (i < len && isMetaWs(tag.charCodeAt(i))) i++;
		let value = '';
		if (i < len && tag.charCodeAt(i) === 61) {
			i++;
			while (i < len && isMetaWs(tag.charCodeAt(i))) i++;
			if (i < len) {
				const q = tag.charCodeAt(i);
				if (q === 34 || q === 39) {
					i++;
					const valStart = i;
					while (i < len && tag.charCodeAt(i) !== q) i++;
					if (isMatch) value = tag.slice(valStart, i);
					if (i < len) i++;
				} else {
					const valStart = i;
					while (
						i < len &&
						!isMetaWs(tag.charCodeAt(i)) &&
						tag.charCodeAt(i) !== 62
					) {
						i++;
					}
					if (isMatch) value = tag.slice(valStart, i);
				}
			}
		}
		if (isMatch) return value;
	}
	return null;
}
