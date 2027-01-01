// Scans HTML markup for real `<meta>` start tags while skipping comments,
// quoted attribute values, and `<script>` / `<style>` raw text elements.
const asciiLower = (c: number): number => (c >= 65 && c <= 90 ? c | 32 : c);

const matchTagName = (
	markup: string,
	start: number,
	end: number,
): 0 | 1 | 2 | 3 | 4 | 5 => {
	const nameLen = end - start;
	if (nameLen === 4) {
		if (
			asciiLower(markup.charCodeAt(start)) === 109 && // m
			asciiLower(markup.charCodeAt(start + 1)) === 101 && // e
			asciiLower(markup.charCodeAt(start + 2)) === 116 && // t
			asciiLower(markup.charCodeAt(start + 3)) === 97 // a
		) {
			return 1;
		}
		return 0;
	}
	if (nameLen === 5) {
		const c0 = asciiLower(markup.charCodeAt(start));
		const c1 = asciiLower(markup.charCodeAt(start + 1));
		if (
			c0 === 115 && // s
			c1 === 116 && // t
			asciiLower(markup.charCodeAt(start + 2)) === 121 && // y
			asciiLower(markup.charCodeAt(start + 3)) === 108 && // l
			asciiLower(markup.charCodeAt(start + 4)) === 101 // e
		) {
			return 2;
		}
		if (
			c0 === 116 && // t
			c1 === 105 && // i
			asciiLower(markup.charCodeAt(start + 2)) === 116 && // t
			asciiLower(markup.charCodeAt(start + 3)) === 108 && // l
			asciiLower(markup.charCodeAt(start + 4)) === 101 // e
		) {
			return 4;
		}
		return 0;
	}
	if (nameLen === 6) {
		if (
			asciiLower(markup.charCodeAt(start)) === 115 && // s
			asciiLower(markup.charCodeAt(start + 1)) === 99 && // c
			asciiLower(markup.charCodeAt(start + 2)) === 114 && // r
			asciiLower(markup.charCodeAt(start + 3)) === 105 && // i
			asciiLower(markup.charCodeAt(start + 4)) === 112 && // p
			asciiLower(markup.charCodeAt(start + 5)) === 116 // t
		) {
			return 3;
		}
		return 0;
	}
	if (nameLen === 8) {
		if (
			asciiLower(markup.charCodeAt(start)) === 116 && // t
			asciiLower(markup.charCodeAt(start + 1)) === 101 && // e
			asciiLower(markup.charCodeAt(start + 2)) === 120 && // x
			asciiLower(markup.charCodeAt(start + 3)) === 116 && // t
			asciiLower(markup.charCodeAt(start + 4)) === 97 && // a
			asciiLower(markup.charCodeAt(start + 5)) === 114 && // r
			asciiLower(markup.charCodeAt(start + 6)) === 101 && // e
			asciiLower(markup.charCodeAt(start + 7)) === 97 // a
		) {
			return 5;
		}
	}
	return 0;
};

const matchesCloseTag = (
	markup: string,
	start: number,
	kind: 2 | 3 | 4 | 5,
): boolean => {
	if (kind === 2) {
		return (
			asciiLower(markup.charCodeAt(start)) === 115 && // s
			asciiLower(markup.charCodeAt(start + 1)) === 116 && // t
			asciiLower(markup.charCodeAt(start + 2)) === 121 && // y
			asciiLower(markup.charCodeAt(start + 3)) === 108 && // l
			asciiLower(markup.charCodeAt(start + 4)) === 101 // e
		);
	}
	if (kind === 4) {
		return (
			asciiLower(markup.charCodeAt(start)) === 116 && // t
			asciiLower(markup.charCodeAt(start + 1)) === 105 && // i
			asciiLower(markup.charCodeAt(start + 2)) === 116 && // t
			asciiLower(markup.charCodeAt(start + 3)) === 108 && // l
			asciiLower(markup.charCodeAt(start + 4)) === 101 // e
		);
	}
	if (kind === 5) {
		return (
			asciiLower(markup.charCodeAt(start)) === 116 && // t
			asciiLower(markup.charCodeAt(start + 1)) === 101 && // e
			asciiLower(markup.charCodeAt(start + 2)) === 120 && // x
			asciiLower(markup.charCodeAt(start + 3)) === 116 && // t
			asciiLower(markup.charCodeAt(start + 4)) === 97 && // a
			asciiLower(markup.charCodeAt(start + 5)) === 114 && // r
			asciiLower(markup.charCodeAt(start + 6)) === 101 && // e
			asciiLower(markup.charCodeAt(start + 7)) === 97 // a
		);
	}
	return (
		asciiLower(markup.charCodeAt(start)) === 115 && // s
		asciiLower(markup.charCodeAt(start + 1)) === 99 && // c
		asciiLower(markup.charCodeAt(start + 2)) === 114 && // r
		asciiLower(markup.charCodeAt(start + 3)) === 105 && // i
		asciiLower(markup.charCodeAt(start + 4)) === 112 && // p
		asciiLower(markup.charCodeAt(start + 5)) === 116 // t
	);
};

const HAS_META_G = /<meta(?:\s|\/|>|$)/gi;

export function collectMetaTags(markup: string): string[] {
	const tags: string[] = [];
	const len = markup.length;
	if (len === 0) return tags;
	let lastMeta = -1;
	HAS_META_G.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = HAS_META_G.exec(markup)) !== null) {
		lastMeta = m.index;
	}
	if (lastMeta === -1) return tags;
	let i = 0;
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
		const tagKind = matchTagName(markup, lt + 1, nameEnd);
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
			tags.push(markup.slice(lt, j + 1));
			i = j + 1;
			continue;
		}
		if (tagKind === 2 || tagKind === 3 || tagKind === 4 || tagKind === 5) {
			const closeLen =
				tagKind === 2 || tagKind === 4 ? 5 : tagKind === 3 ? 6 : 8;
			let search = j + 1;
			let next = len;
			while (search < len) {
				const idx = markup.indexOf('</', search);
				if (idx === -1) break;
				const nameStart = idx + 2;
				const afterPos = nameStart + closeLen;
				if (afterPos <= len && matchesCloseTag(markup, nameStart, tagKind)) {
					const after = markup.charCodeAt(afterPos);
					if (
						after === 62 ||
						after === 32 ||
						after === 9 ||
						after === 10 ||
						after === 12 ||
						after === 13 ||
						after === 47
					) {
						const closeEnd = markup.indexOf('>', afterPos);
						next = closeEnd === -1 ? len : closeEnd + 1;
						break;
					}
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
		const attrName = tag.slice(nameStart, i).toLowerCase();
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
					value = tag.slice(valStart, i);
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
					value = tag.slice(valStart, i);
				}
			}
		}
		if (attrName === name) return value;
	}
	return null;
}
