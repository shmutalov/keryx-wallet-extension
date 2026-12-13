// Decision requests — keryx-node H18 tiers 0 and 1 (Kev-4B, GLiDE-9B).
//
// A decision model does not generate text: it scores the options of a typed
// question over a state. The request's sealed plaintext is a KXDQ structure in
// place of a prompt, with max_tokens 0 (consensus refuses anything else), and
// the sealed answer is a KXDA one. Port of keryx-node
// `verifiable-inference/src/decision.rs`; keryx-labs.com /infer asks and reads
// decisions the same way.
//
//   "KXDQ" [version 1] [kind] [state: u32 len] [instructions: u32 len]
//     [n] n × ([key: u16 len] [description: u16 len])
//   "KXDA" [n] n × [position: u32] n × [score: f32]          (all little-endian)

const REQUEST_MAGIC = [0x4b, 0x58, 0x44, 0x51]; // KXDQ
const ANSWER_MAGIC = [0x4b, 0x58, 0x44, 0x41]; // KXDA
const REQUEST_VERSION = 1;
export const MAX_OPTIONS = 255;

/** Question kinds → wire value (keryx-node QuestionType). */
const KINDS = { choice: 0, score: 1, yesno: 2 };

/**
 * The options of a question, from its textarea: one per line, "key" or
 * "key: description" for a choice, one level description per line (lowest first)
 * for a score. A yes/no question always has the options `false`, `true`.
 */
export function parseOptions(kind, text) {
  if (kind === 'yesno') return [{ key: 'false', description: '' }, { key: 'true', description: '' }];
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (kind === 'score') return lines.map((l, i) => ({ key: String(i + 1), description: l }));
  return lines.map((l) => {
    const at = l.search(/[:：]/); // also the full-width colon of Chinese input
    return at > 0
      ? { key: l.slice(0, at).trim(), description: l.slice(at + 1).trim() }
      : { key: l, description: '' };
  });
}

/**
 * The plaintext to seal for a decision: `instructions` is the question, `state`
 * the context it is asked over (may be empty). Throws on a malformed question —
 * miners drop those unanswered, and the reward would be lost.
 *
 * @param {{kind: 'yesno'|'choice'|'score', state?: string, instructions: string, options: {key: string, description: string}[]}} q
 * @returns {Uint8Array}
 */
export function encodeDecision({ kind, state = '', instructions, options }) {
  if (!(kind in KINDS)) throw new Error(`Unknown decision kind: ${kind}`);
  if (options.length < 2 || options.length > MAX_OPTIONS) {
    throw new Error(`A decision needs 2 to ${MAX_OPTIONS} options`);
  }
  const wellFormed = {
    yesno: () => options.length === 2 && options[0].key === 'false' && options[1].key === 'true',
    score: () => options.every((o) => o.description),
    choice: () => options.every((o) => o.key),
  };
  if (!wellFormed[kind]()) throw new Error('Malformed decision options');

  const parts = [new Uint8Array([...REQUEST_MAGIC, REQUEST_VERSION, KINDS[kind]])];
  const put = (text, lenBytes) => {
    const bytes = new TextEncoder().encode(text);
    if (bytes.length >= 2 ** (8 * lenBytes)) throw new Error('A decision option is too long');
    const len = new Uint8Array(lenBytes);
    for (let i = 0; i < lenBytes; i++) len[i] = Math.floor(bytes.length / 2 ** (8 * i)) & 0xff;
    parts.push(len, bytes);
  };
  put(state, 4);
  put(instructions, 4);
  parts.push(new Uint8Array([options.length]));
  for (const o of options) {
    put(o.key, 2);
    put(o.description, 2);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * The scores of a decision answer's plaintext, one per option of the question;
 * null when it is not a KXDA answer over exactly `nOptions` finite scores.
 */
export function decisionScores(plain, nOptions) {
  if (plain.length !== 5 + 8 * nOptions || ANSWER_MAGIC.some((b, i) => plain[i] !== b) || plain[4] !== nOptions) return null;
  const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
  const scores = Array.from({ length: nOptions }, (_, i) => view.getFloat32(5 + 4 * (nOptions + i), true));
  return scores.every(Number.isFinite) ? scores : null;
}

/** Softmax of the scores: how likely each option is. */
export function probabilities(scores) {
  const max = Math.max(...scores);
  const exps = scores.map((s) => Math.exp(s - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

/** How an option reads in the UI; `words` localizes yes/no. */
export function optionText(kind, option, words) {
  if (kind === 'yesno') return option.key === 'true' ? words.yes : words.no;
  if (kind === 'score') return `${option.key}. ${option.description}`;
  return option.description ? `${option.key}: ${option.description}` : option.key;
}

/** An answered decision as text: the verdict, then every option with its probability. */
export function decisionText({ kind, options }, scores, words) {
  const probs = probabilities(scores);
  const best = probs.indexOf(Math.max(...probs));
  const percent = (p) => `${(100 * p).toFixed(1)}%`;
  const lines = options.map((o, i) =>
    `${i === best ? '→' : ' '} ${percent(probs[i]).padStart(6)}  ${optionText(kind, o, words)}`);
  return `${optionText(kind, options[best], words)} (${percent(probs[best])})\n\n${lines.join('\n')}`;
}
