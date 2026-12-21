/**
 * BIP39 24-word recovery mnemonic (docs/01 §2.2). The mnemonic encodes 256 bits
 * of entropy; `MVK = SHA-256(entropy)`, so the mnemonic alone recovers every key
 * in the tree and nothing else is needed for disaster recovery.
 */
import { entropyToMnemonic, generateMnemonic, mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english.js';
import { wordlist as simplifiedChinese } from '@scure/bip39/wordlists/simplified-chinese.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomInt } from './bytes.ts';

export type MnemonicLanguage = 'english' | 'chinese_simplified';

export const MNEMONIC_WORDLISTS: Record<MnemonicLanguage, string[]> = {
  english,
  chinese_simplified: simplifiedChinese,
};

export const MNEMONIC_WORDS = 24;

export interface GeneratedMnemonic {
  /** 24 space-separated words (English; the universal recovery form). */
  mnemonic: string;
  entropy: Uint8Array;
}

export function generateRecoveryMnemonic(): GeneratedMnemonic {
  const mnemonic = generateMnemonic(english, 256);
  return { mnemonic, entropy: mnemonicToEntropy(mnemonic, english) };
}

/** Accept either language; returns the canonical English form plus the entropy. */
export function parseRecoveryMnemonic(input: string): { mnemonic: string; entropy: Uint8Array; language: MnemonicLanguage } {
  const words = input.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length !== MNEMONIC_WORDS) throw new Error(`recovery mnemonic must have ${MNEMONIC_WORDS} words (got ${words.length})`);
  const candidates: MnemonicLanguage[] = ['english', 'chinese_simplified'];
  for (const language of candidates) {
    const list = MNEMONIC_WORDLISTS[language];
    // Chinese words must match exactly (lowercasing is a no-op); English matching is case-insensitive.
    if (words.every((w) => list.includes(w))) {
      const joined = words.join(' ');
      if (!validateMnemonic(joined, list)) throw new Error('recovery mnemonic failed its checksum — check the word order and spelling');
      const entropy = mnemonicToEntropy(joined, list);
      return language === 'english' ? { mnemonic: joined, entropy, language } : { mnemonic: entropyToMnemonic(entropy, english), entropy, language };
    }
  }
  throw new Error('recovery mnemonic contains words that are not in the BIP39 word list');
}

/** The 24-word wizard check: three distinct random positions the user must type back (docs/01 §2.2 step 1). */
export function mnemonicChallenge(): [number, number, number] {
  const picked = new Set<number>();
  while (picked.size < 3) picked.add(randomInt(MNEMONIC_WORDS));
  const [a, b, c] = [...picked].sort((x, y) => x - y) as [number, number, number];
  return [a, b, c];
}

/** `answers` are indexed by the challenge positions. Returns the wrong positions. */
export function checkMnemonicChallenge(mnemonic: string, positions: [number, number, number], answers: string[]): number[] {
  const words = mnemonic.trim().toLowerCase().split(/\s+/);
  const wrong: number[] = [];
  positions.forEach((pos, i) => {
    const given = (answers[i] ?? '').trim().toLowerCase();
    if (!given || given !== words[pos]) wrong.push(pos);
  });
  return wrong;
}

/** The sentence for stored entropy (BIP39-256), in either word list. */
export function mnemonicFromEntropy(entropy: Uint8Array, language: MnemonicLanguage = 'english'): string {
  if (entropy.length !== 32) throw new Error('BIP39-256 entropy must be 32 bytes');
  return entropyToMnemonic(entropy, MNEMONIC_WORDLISTS[language]);
}

/** `MVK = SHA-256(entropy)` — the 256-bit Master Vault Key. */
export function mvkFromEntropy(entropy: Uint8Array): Uint8Array {
  if (entropy.length !== 32) throw new Error('BIP39-256 entropy must be 32 bytes');
  return sha256(entropy);
}

export function mvkFromMnemonic(input: string): { mvk: Uint8Array; mnemonic: string } {
  const { mnemonic, entropy } = parseRecoveryMnemonic(input);
  return { mvk: mvkFromEntropy(entropy), mnemonic };
}
