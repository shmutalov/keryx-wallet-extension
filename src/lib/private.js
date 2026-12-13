// Private (end-to-end encrypted) AI inference — keryx-node H14.
//
// From the H14 hardfork (keryx-node `private_inference_activation`, mainnet
// DAA 121,985,000) every AiRequest prompt must be a sealed envelope readable
// only by the miners of the requested tier, and every answer comes back
// inline in the AiResponse, sealed to the requester. Port of keryx-node
// `inference/src/private.rs` (wire formats, key schedule) and
// `consensus/core/src/collateral.rs` (target cohort); see docs/PROTOCOL.md.
//
// Request envelope = the whole `prompt` field of the AiRequest payload:
//   [magic 00 'K' 'X' 'P'] [version 01] [ephemeral pubkey: 33 compressed]
//   [nonce: 12] [n: 1, 1..=128]
//   n × { [escrow pubkey: 32 x-only, strictly ascending] [wrapped root key: 48] }
//   [ChaCha20-Poly1305(k_prompt, nonce, prompt)]
// Response envelope = the AiResponse inline body:
//   [magic] [version] [nonce: 12] [ChaCha20-Poly1305(k_response, nonce, answer)]
//
// Keys: ss_i = SHA-256(compressed ECDH(e, lift_x(R_i))) (libsecp default),
// kek_i = HKDF(salt, ss_i, "kek" ‖ E ‖ R_i) wraps the root key under the
// 52-byte request header as AAD; k_prompt = HKDF(salt, root, "prompt") with
// AAD = request header ‖ envelope header. Answers are sealed with AAD =
// request id ‖ responder key; the request id is the AiRequest's tx id (H8
// request identity). Two key schedules, neither on the wire (a responder finds
// the one whose KEK authenticates its wrapped root key):
//   1 (H14): salt "KeryxPrivateInferenceV1", the secret IS the root key, `e`
//     random, k_response = HKDF(root, "response" ‖ R_i) — derivable by every
//     recipient, so a miner could re-seal a competitor's answer as its own.
//   2 (keryx-node 1.6.5+, sealed from H15): salt "KeryxPrivateInferenceV2",
//     the secret is a seed: root = HKDF(seed, "root"), e = the first valid
//     scalar of HKDF(seed, "ephemeral" ‖ ctr), k_response = HKDF(ss_i ‖ root,
//     "response" ‖ R_i) — only responder i and the requester know ss_i.
//
// The request secret is derived, not drawn: HKDF(salt "KeryxChatRootKeyV1",
// ikm = account private key, info = "root" ‖ cohort seed), as the
// keryx-labs.com /infer page derives its (schedule-1) root key. The cohort
// seed is the outpoint the first input spends, which no other transaction can
// spend, so every request gets its own secret, used under exactly one
// schedule, and no secret is ever stored.
//
// From H15 (stage-2 traces) the sealed answer plaintext is `text ‖ token ids
// (u32le) ‖ count (u32le) ‖ "KXTK"` (keryx-node verifiable-inference/src/
// answer.rs); openResponse returns the text only. An H18 decision answer
// (decision.js) carries the same trailer, with no ids, after its KXDA bytes.

import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { blake2b } from '@noble/hashes/blake2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';

const utf8 = (s) => new TextEncoder().encode(s);

export const PRIVATE_MAGIC = new Uint8Array([0x00, 0x4b, 0x58, 0x50]); // 00 'K' 'X' 'P'
export const PRIVATE_VERSION = 1;
/** Recipients one envelope may name — the whole target cohort. */
export const MAX_PRIVATE_RECIPIENTS = 128;
/** The fixed AiRequest header before the prompt: model id, max_tokens, reward, fee. */
export const AI_REQUEST_HEADER_LEN = 52;
/** Largest AiRequest payload before H14 (plaintext prompts). */
export const MAX_AI_REQUEST_PAYLOAD_LEN = 4096;
/** Largest AiRequest payload from H14 on (sealed prompts). */
export const MAX_AI_REQUEST_PRIVATE_PAYLOAD_LEN = 65536;
/** keryx-cli and keryx-labs.com also seal to the providers of the last 18,000 DAA (~30 min). */
export const SEAL_WINDOW_DAA = 18000;

const NONCE_LEN = 12;
const TAG_LEN = 16;
const ENTRY_LEN = 32 + 32 + TAG_LEN; // escrow key + wrapped root key
const REQUEST_HEADER_LEN = PRIVATE_MAGIC.length + 1 + 33 + NONCE_LEN + 1;
const RESPONSE_HEADER_LEN = PRIVATE_MAGIC.length + 1 + NONCE_LEN;

/** Key schedule of the H14 clients: the request secret is the root key. */
export const KEY_SCHEDULE_V1 = 1;
/** Key schedule 2: the request secret seeds the root key and the ephemeral key. */
export const KEY_SCHEDULE_V2 = 2;

const KDF_SALTS = { [KEY_SCHEDULE_V1]: utf8('KeryxPrivateInferenceV1'), [KEY_SCHEDULE_V2]: utf8('KeryxPrivateInferenceV2') };
const INFO_KEK = utf8('kek');
const INFO_PROMPT = utf8('prompt');
const INFO_RESPONSE = utf8('response');
const INFO_EPHEMERAL = utf8('ephemeral');
const COHORT_DOMAIN = utf8('KeryxPrivateCohortV1');
const SECRET_SALT = utf8('KeryxChatRootKeyV1');
const INFO_ROOT = utf8('root');
const TOKENS_MAGIC = utf8('KXTK');

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function compare(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** Strict hex → bytes: these values come from the API host, never trust their shape. */
export function hexBytes(hex, len) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  if (len !== undefined && out.length !== len) throw new Error(`Expected ${len} bytes, got ${out.length}`);
  return out;
}

export function toHex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

function saltOf(schedule) {
  const salt = KDF_SALTS[schedule];
  if (!salt) throw new Error(`Unknown key schedule: ${schedule}`);
  return salt;
}

const kdf = (schedule, ikm, ...info) => hkdf(sha256, ikm, saltOf(schedule), concat(...info), 32);

/** The root key the recipients unwrap. */
const rootKeyOf = (secret, schedule) => (schedule === KEY_SCHEDULE_V1 ? secret : kdf(KEY_SCHEDULE_V2, secret, INFO_ROOT));

/** Key schedule 2's ephemeral secret: the first valid scalar of HKDF(seed, "ephemeral" ‖ ctr). */
function ephemeralV2(secret) {
  for (let ctr = 0; ctr <= 255; ctr++) {
    const k = kdf(KEY_SCHEDULE_V2, secret, INFO_EPHEMERAL, new Uint8Array([ctr]));
    if (secp256k1.utils.isValidSecretKey(k)) return k;
  }
  throw new Error('No valid ephemeral scalar'); // probability ~2^-128 per try
}

/** BIP-340 even-Y lift of an x-only key, compressed. */
function liftX(key) {
  try {
    return secp256k1.Point.fromBytes(concat(new Uint8Array([0x02]), key)).toBytes(true);
  } catch {
    throw new Error('Invalid escrow key');
  }
}

const ecdh = (secretKey, point) => sha256(secp256k1.getSharedSecret(secretKey, point, true));

function responseKey(schedule, shared, rootKey, responder) {
  return schedule === KEY_SCHEDULE_V1
    ? kdf(KEY_SCHEDULE_V1, rootKey, INFO_RESPONSE, responder)
    : kdf(KEY_SCHEDULE_V2, concat(shared, rootKey), INFO_RESPONSE, responder);
}

const hasMagic = (bytes) => bytes.length >= PRIVATE_MAGIC.length && compare(bytes.subarray(0, 4), PRIVATE_MAGIC) === 0;

/** The 52-byte AiRequest header — bound into every key wrap and the prompt as AAD. */
export function requestHeader(modelIdHex, maxTokens, rewardSompi, priorityFeeSompi) {
  if (!Number.isInteger(maxTokens) || maxTokens < 0 || maxTokens > 0xffffffff) throw new Error('max_tokens out of range');
  for (const [v, what] of [[rewardSompi, 'inference reward'], [priorityFeeSompi, 'priority fee']]) {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error(`Invalid ${what}`);
  }
  const out = new Uint8Array(AI_REQUEST_HEADER_LEN);
  const view = new DataView(out.buffer);
  out.set(hexBytes(modelIdHex, 32), 0);
  view.setUint32(32, maxTokens, true);
  view.setBigUint64(36, BigInt(rewardSompi), true);
  view.setBigUint64(44, BigInt(priorityFeeSompi), true);
  return out;
}

/** Cohort seed of a request whose first input spends `txId:index` (`txid ‖ u32le index`). */
export function cohortSeed(txId, index) {
  const seed = new Uint8Array(36);
  seed.set(hexBytes(txId, 32), 0);
  new DataView(seed.buffer).setUint32(32, index, true);
  return seed;
}

/** Rank of an escrow key in the target cohort drawn from `seed`; lower ranks are kept. */
export function cohortRank(seed, key) {
  return blake2b(concat(COHORT_DOMAIN, seed, key), { dkLen: 32 });
}

function uniqueKeys(keysHex) {
  return [...new Set(keysHex.map((k) => k.toLowerCase()))].map((k) => hexBytes(k, 32)).sort(compare);
}

function byRank(seed, keys) {
  return keys
    .map((key) => ({ key, rank: cohortRank(seed, key) }))
    .sort((a, b) => compare(a.rank, b.rank) || compare(a.key, b.key))
    .map((e) => e.key);
}

/**
 * The escrow keys (hex, ascending) a request seeded with `seed` is sealed to:
 * the target cohort — the whole tier cohort up to 128 keys, else its 128
 * lowest-ranked — which the mempool requires in full, completed by rank with
 * the tier's providers of the last SEAL_WINDOW_DAA up to the 128 cap, so
 * miners that rejoin before the request arms can read it too.
 */
export function sealRecipients(seed, cohortHex, windowHex = []) {
  let target = uniqueKeys(cohortHex);
  if (target.length > MAX_PRIVATE_RECIPIENTS) target = byRank(seed, target).slice(0, MAX_PRIVATE_RECIPIENTS);
  const named = new Set(target.map(toHex));
  const extra = byRank(seed, uniqueKeys(windowHex).filter((k) => !named.has(toHex(k))))
    .slice(0, MAX_PRIVATE_RECIPIENTS - target.length);
  return [...target, ...extra].sort(compare).map(toHex);
}

/**
 * The request's secret, derived like keryx-labs.com /infer derives its root key:
 * HKDF(salt "KeryxChatRootKeyV1", privkey, "root" ‖ cohort seed). Under key
 * schedule 1 it is the root key, under schedule 2 the seed.
 */
export function deriveRequestSecret(privateKeyHex, seed) {
  return hkdf(sha256, hexBytes(privateKeyHex, 32), SECRET_SALT, concat(INFO_ROOT, seed), 32);
}

/** Largest prompt (bytes) an envelope naming `n` recipients fits in a payload of `maxPayload`. */
export function maxPrivatePromptLen(n, maxPayload = MAX_AI_REQUEST_PRIVATE_PAYLOAD_LEN) {
  const cap = Math.min(maxPayload, MAX_AI_REQUEST_PRIVATE_PAYLOAD_LEN);
  return Math.max(0, cap - AI_REQUEST_HEADER_LEN - (REQUEST_HEADER_LEN + ENTRY_LEN * n + TAG_LEN));
}

/**
 * Largest AiRequest payload a transaction with `nInputs` inputs can carry
 * within the standard mass limits: transient mass (4 per byte) under the
 * AiRequest allowance of (64 KiB + 4 KiB) × 4, compute mass (1 per byte,
 * 1000 per sig-op, 10 per script byte) under 100,000. Same conservative
 * size estimate as keryx-labs.com.
 */
export function maxRequestPayloadLen(nInputs) {
  const overhead = 120 + 130 * nInputs + 180;
  return Math.max(0, Math.min(
    MAX_AI_REQUEST_PRIVATE_PAYLOAD_LEN,
    MAX_AI_REQUEST_PRIVATE_PAYLOAD_LEN + 4096 - overhead,
    100000 - overhead - 1000 * nInputs - 1200
  ));
}

/** Whether bytes start with the envelope marker (no plaintext UTF-8 prompt can). */
export function isSealed(bytes) {
  return hasMagic(bytes);
}

/**
 * Requester side: the AiRequest payload (hex) carrying `prompt` (text, or the
 * bytes of a decision request) sealed to
 * `recipientsHex` (escrow keys, any order) under key `schedule`. `secret`
 * comes from deriveRequestSecret.
 */
export function sealRequest({ modelIdHex, maxTokens, rewardSompi, priorityFeeSompi, prompt, recipientsHex, secret, schedule, maxPayload }) {
  const salt = saltOf(schedule);
  const keys = uniqueKeys(recipientsHex);
  if (keys.length === 0) throw new Error('No recipients: no miner of this tier is eligible right now');
  if (keys.length > MAX_PRIVATE_RECIPIENTS) throw new Error(`Too many recipients: ${keys.length}`);
  if (secret?.length !== 32) throw new Error('Request secret must be 32 bytes');
  const points = keys.map(liftX);
  const message = typeof prompt === 'string' ? utf8(prompt) : prompt;
  const maxPrompt = maxPrivatePromptLen(keys.length, maxPayload);
  if (message.length > maxPrompt) {
    throw new Error(`Prompt of ${message.length} bytes does not fit (maximum ${maxPrompt} for ${keys.length} recipients)`);
  }

  const rootKey = rootKeyOf(secret, schedule);
  const header = requestHeader(modelIdHex, maxTokens, rewardSompi, priorityFeeSompi);
  const nonce = randomBytes(NONCE_LEN);
  // Schedule 2 derives `e` from the secret, so the requester can recompute it for the answers.
  const ephemeral = schedule === KEY_SCHEDULE_V2 ? ephemeralV2(secret) : secp256k1.utils.randomSecretKey();
  const E = secp256k1.getPublicKey(ephemeral, true);
  const entries = keys.map((key, i) => {
    const kek = hkdf(sha256, ecdh(ephemeral, points[i]), salt, concat(INFO_KEK, E, key), 32);
    return concat(key, chacha20poly1305(kek, nonce, header).encrypt(rootKey));
  });
  const envelopeHeader = concat(PRIVATE_MAGIC, new Uint8Array([PRIVATE_VERSION]), E, nonce,
    new Uint8Array([keys.length]), ...entries);
  const kPrompt = kdf(schedule, rootKey, INFO_PROMPT);
  const ciphertext = chacha20poly1305(kPrompt, nonce, concat(header, envelopeHeader)).encrypt(message);
  return toHex(concat(header, envelopeHeader, ciphertext));
}

function parseRequestEnvelope(payload) {
  const prompt = payload.subarray(AI_REQUEST_HEADER_LEN);
  if (!hasMagic(prompt)) throw new Error('Not a private-inference envelope');
  if (prompt.length < REQUEST_HEADER_LEN) throw new Error('Truncated envelope');
  if (prompt[4] !== PRIVATE_VERSION) throw new Error('Unsupported envelope version');
  const n = prompt[50];
  const headerLen = REQUEST_HEADER_LEN + ENTRY_LEN * n;
  if (n === 0 || prompt.length < headerLen + TAG_LEN) throw new Error('Truncated envelope');
  return {
    header: payload.subarray(0, AI_REQUEST_HEADER_LEN),
    ephemeral: prompt.subarray(5, 38),
    nonce: prompt.subarray(38, 50),
    recipients: Array.from({ length: n }, (_, i) => {
      const at = REQUEST_HEADER_LEN + i * ENTRY_LEN;
      return { key: prompt.subarray(at, at + 32), wrapped: prompt.subarray(at + 32, at + ENTRY_LEN) };
    }),
    envelopeHeader: prompt.subarray(0, headerLen),
    ciphertext: prompt.subarray(headerLen),
  };
}

function decryptPrompt(schedule, rootKey, env) {
  const aad = concat(env.header, env.envelopeHeader);
  return new TextDecoder().decode(chacha20poly1305(kdf(schedule, rootKey, INFO_PROMPT), env.nonce, aad).decrypt(env.ciphertext));
}

/** Requester side: the plaintext of one's own sealed request, from its payload bytes. */
export function openOwnPrompt(secret, schedule, payload) {
  return decryptPrompt(schedule, rootKeyOf(secret, schedule), parseRequestEnvelope(payload));
}

/**
 * The text of a sealed answer's plaintext: from H15 a stage-2 answer appends
 * the generated token ids, `text ‖ ids (u32le) ‖ count (u32le) ‖ "KXTK"`
 * (keryx-node verifiable-inference/src/answer.rs `decode`); anything else is
 * all text.
 */
export function answerText(plain) {
  const body = plain.length - 8;
  if (body < 0 || compare(plain.subarray(body + 4), TOKENS_MAGIC) !== 0) return plain;
  const n = new DataView(plain.buffer, plain.byteOffset + body, 4).getUint32(0, true);
  const textLen = body - 4 * n;
  return textLen < 0 ? plain : plain.subarray(0, textLen);
}

/**
 * Requester side: the answer bytes a responder sealed for request
 * `requestIdHex` (the AiRequest tx id), without the token-id trailer. Throws
 * when the body does not open — a responder that could not read the request
 * answers with a plaintext note.
 */
export function openResponseBytes(secret, schedule, requestIdHex, responderHex, body) {
  if (!hasMagic(body) || body.length < RESPONSE_HEADER_LEN + TAG_LEN) throw new Error('Not a private-inference envelope');
  if (body[4] !== PRIVATE_VERSION) throw new Error('Unsupported envelope version');
  const responder = hexBytes(responderHex, 32);
  const shared = schedule === KEY_SCHEDULE_V2 ? ecdh(ephemeralV2(secret), liftX(responder)) : null;
  const key = responseKey(schedule, shared, rootKeyOf(secret, schedule), responder);
  const aad = concat(hexBytes(requestIdHex, 32), responder);
  const nonce = body.subarray(PRIVATE_MAGIC.length + 1, RESPONSE_HEADER_LEN);
  return answerText(chacha20poly1305(key, nonce, aad).decrypt(body.subarray(RESPONSE_HEADER_LEN)));
}

/** openResponseBytes, as the text of a generated answer. */
export function openResponse(...args) {
  return new TextDecoder().decode(openResponseBytes(...args));
}

// --- responder side (what a tier miner does) — used by the test suites ----------

/**
 * Miner side: opens a sealed request of either key schedule with its escrow
 * secret → { prompt, schedule, responseKey, recipients }.
 */
export function openRequest(payload, escrowSecretHex) {
  const env = parseRequestEnvelope(payload);
  let sk = hexBytes(escrowSecretHex, 32);
  const full = secp256k1.getPublicKey(sk, true);
  const mine = full.subarray(1);
  const entry = env.recipients.find((r) => compare(r.key, mine) === 0);
  if (!entry) throw new Error('This escrow key is not among the envelope recipients');
  if (full[0] === 0x03) {
    // The requester lifted the x-only key to its even-Y point: negate the secret to match.
    const n = secp256k1.Point.CURVE().n;
    sk = hexBytes((n - BigInt('0x' + toHex(sk))).toString(16).padStart(64, '0'), 32);
  }
  const shared = ecdh(sk, env.ephemeral);
  // The schedule is the one whose KEK authenticates the wrapped root key (schedule 2 first).
  for (const schedule of [KEY_SCHEDULE_V2, KEY_SCHEDULE_V1]) {
    let rootKey;
    try {
      const kek = hkdf(sha256, shared, saltOf(schedule), concat(INFO_KEK, env.ephemeral, mine), 32);
      rootKey = chacha20poly1305(kek, env.nonce, env.header).decrypt(entry.wrapped);
    } catch {
      continue;
    }
    return {
      prompt: decryptPrompt(schedule, rootKey, env),
      schedule,
      responseKey: responseKey(schedule, shared, rootKey, mine),
      recipients: env.recipients.map((r) => toHex(r.key)),
    };
  }
  throw new Error('Authentication failed: wrong key or tampered request');
}

/** Miner side: seals `answer` (text or bytes) under the key openRequest returned (the AiResponse inline body). */
export function sealResponse(responseKeyBytes, requestIdHex, responderHex, answer) {
  const responder = hexBytes(responderHex, 32);
  const nonce = randomBytes(NONCE_LEN);
  const aad = concat(hexBytes(requestIdHex, 32), responder);
  const plain = typeof answer === 'string' ? utf8(answer) : answer;
  const ct = chacha20poly1305(responseKeyBytes, nonce, aad).encrypt(plain);
  return concat(PRIVATE_MAGIC, new Uint8Array([PRIVATE_VERSION]), nonce, ct);
}
