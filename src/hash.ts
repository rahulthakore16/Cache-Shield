const FNV64_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

/**
 * Pure TypeScript 64-bit FNV-1a hash over UTF-8 code units.
 * Returns a zero-padded 16-character lowercase hex digest with zero host dependencies.
 */
export function fnv1a64Hex(input: string): string {
  let hash = FNV64_OFFSET_BASIS;

  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x80) {
      hash ^= BigInt(code);
      hash = (hash * FNV64_PRIME) & MASK_64;
    } else if (code < 0x800) {
      hash ^= BigInt(0xc0 | (code >> 6));
      hash = (hash * FNV64_PRIME) & MASK_64;
      hash ^= BigInt(0x80 | (code & 0x3f));
      hash = (hash * FNV64_PRIME) & MASK_64;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
        hash ^= BigInt(0xf0 | (cp >> 18));
        hash = (hash * FNV64_PRIME) & MASK_64;
        hash ^= BigInt(0x80 | ((cp >> 12) & 0x3f));
        hash = (hash * FNV64_PRIME) & MASK_64;
        hash ^= BigInt(0x80 | ((cp >> 6) & 0x3f));
        hash = (hash * FNV64_PRIME) & MASK_64;
        hash ^= BigInt(0x80 | (cp & 0x3f));
        hash = (hash * FNV64_PRIME) & MASK_64;
        i++;
        continue;
      }
      hash ^= BigInt(0xe0 | (code >> 12));
      hash = (hash * FNV64_PRIME) & MASK_64;
      hash ^= BigInt(0x80 | ((code >> 6) & 0x3f));
      hash = (hash * FNV64_PRIME) & MASK_64;
      hash ^= BigInt(0x80 | (code & 0x3f));
      hash = (hash * FNV64_PRIME) & MASK_64;
    } else {
      hash ^= BigInt(0xe0 | (code >> 12));
      hash = (hash * FNV64_PRIME) & MASK_64;
      hash ^= BigInt(0x80 | ((code >> 6) & 0x3f));
      hash = (hash * FNV64_PRIME) & MASK_64;
      hash ^= BigInt(0x80 | (code & 0x3f));
      hash = (hash * FNV64_PRIME) & MASK_64;
    }
  }

  return hash.toString(16).padStart(16, '0');
}

export function hashClaudeMdContents(
  rootClaudeMd: string | null,
  dotClaudeMd: string | null,
): string {
  const canonical = [
    'CLAUDE.md:',
    rootClaudeMd ?? '<missing>',
    '\u0000.claude/CLAUDE.md:',
    dotClaudeMd ?? '<missing>',
  ].join('');
  return fnv1a64Hex(canonical);
}

export function hashToolNames(toolNames: readonly string[]): string {
  const sorted = [...toolNames].sort();
  return fnv1a64Hex(sorted.join('\u0000'));
}
