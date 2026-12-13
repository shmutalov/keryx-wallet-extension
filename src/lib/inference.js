// AI inference requests — the one submit path behind the popup's AI page and
// the dApp provider's `submitInference` approval.
//
// Before H14 the prompt travels in plaintext; from H14 (keryx-node
// `private_inference_activation`) it is sealed to the miners of the model's
// tier and the answer comes back sealed to this wallet (private.js) — under
// key schedule 1 until H15, schedule 2 from H15, as keryx-cli does (miners
// that predate schedule 2 cannot open it; H15 makes them upgrade). A sealed
// request is recorded per account with its schedule (requests.js) so its
// answer can be opened whenever the popup is next open.
//
// From H18 the two lowest tiers serve decision models: such a request seals a
// structured question (decision.js) in place of the prompt, with max_tokens 0,
// and its answer is a score per option.

import { api } from './api.js';
import { buildInferencePayload, buildInferenceTx, selectInferenceUtxos } from './tx.js';
import { decisionScores, encodeDecision } from './decision.js';
import { getModel, isH14Active, isH15Active, selectableModels, H14_ACTIVATION_DAA } from './models.js';
import {
  cohortSeed,
  deriveRequestSecret,
  hexBytes,
  KEY_SCHEDULE_V1,
  KEY_SCHEDULE_V2,
  maxRequestPayloadLen,
  openResponse,
  openResponseBytes,
  sealRecipients,
  sealRequest,
  toHex,
} from './private.js';
import { addRequest } from './requests.js';

/**
 * Plaintext requests stop this many DAA (~1 min) before the H14 gate: one
 * built just before it could be mined just after it, where it is invalid. A
 * sealed one mined before the gate would be read as a plaintext prompt.
 */
export const H14_SWITCH_MARGIN_DAA = 600;

/** A request still unanswered this long after sending is given up on (same as keryx-labs.com). */
export const ANSWER_TIMEOUT_MS = 15 * 60 * 1000;

/** 'plain' before H14, 'switching' right at the gate (no request can be sent safely), 'sealed' from H14. */
export function inferenceEra(daaScore) {
  if (isH14Active(daaScore)) return 'sealed';
  return daaScore >= H14_ACTIVATION_DAA - H14_SWITCH_MARGIN_DAA ? 'switching' : 'plain';
}

/** The key schedule a request sealed at `daaScore` uses: 2 from H15, else 1. */
export function keyScheduleAt(daaScore) {
  return isH15Active(daaScore) ? KEY_SCHEDULE_V2 : KEY_SCHEDULE_V1;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The tier's miners to seal to: `{ cohort, window }` escrow keys of the providers serving `model`. */
async function providersOf(model) {
  for (let attempt = 0; ; attempt++) {
    const res = await api.aiProviders();
    const keysOf = (list) => (Array.isArray(list) ? list : [])
      .filter((p) => (p.model_id ?? '').toLowerCase() === model.idHex)
      .map((p) => p.escrow_pubkey);
    const providers = { cohort: keysOf(res?.cohort), window: keysOf(res?.window) };
    if (providers.cohort.length > 0 || attempt === 1) return providers;
    await sleep(1000); // the host caches the cohort for a few seconds
  }
}

/**
 * Build, sign and broadcast an AiRequest for the active account. `sealed`
 * is the era the caller priced the request for; if the network has crossed
 * the H14 gate since, nothing is sent (the reward rules differ). Nor is it
 * when the network no longer serves the model: such a request is invalid.
 *
 * A decision model takes `decision` ({ kind, state, options }, see
 * decision.js) with `prompt` as the question; `maxTokens` is then ignored.
 *
 * @returns {Promise<{ txId: string, sealed: boolean, recipients: number }>}
 */
export async function submitInference({ wallet, modelKey, prompt, decision, maxTokens, rewardSompi, feeSompi, sealed, origin, onStep = () => {} }) {
  const model = getModel(modelKey);
  if (!model) throw new Error(`Unknown model: ${modelKey}`);
  // Sending either kind of request to the other kind of model loses the reward.
  if (!!decision !== !!model.decision) {
    throw new Error(model.decision ? `${model.name} only answers decisions` : `${model.name} does not answer decisions`);
  }
  const message = decision ? encodeDecision({ ...decision, instructions: prompt }) : prompt;
  if (decision) maxTokens = 0;
  onStep('utxos');
  const [utxos, info] = await Promise.all([api.utxos(wallet.address, 400), api.info()]);
  const daa = info?.last_daa_score ?? 0;
  const era = inferenceEra(daa);
  if (era === 'switching') {
    throw new Error('The H14 network upgrade activates in about a minute — nothing has been sent. Try again once it is live.');
  }
  if ((era === 'sealed') !== sealed) {
    throw new Error('The H14 network upgrade just activated and changed inference pricing — nothing has been sent. Review the new cost and submit again.');
  }
  if (!selectableModels(daa).includes(model)) {
    throw new Error(`The network does not serve ${model.name} — nothing has been sent. Pick another model.`);
  }
  const selected = selectInferenceUtxos({ utxos, feeSompi, rewardSompi, currentDaaScore: daa });
  const build = (payloadHex) => buildInferenceTx({
    selectedUtxos: selected,
    changeAddress: wallet.address,
    feeSompi,
    privateKeyHex: wallet.privateKeyHex,
    currentDaaScore: daa,
    payloadHex,
    rewardSompi,
  });

  if (!sealed) {
    onStep('signing');
    const built = build(buildInferencePayload(prompt, model.idHex, maxTokens, rewardSompi, feeSompi));
    onStep('broadcasting');
    const res = await api.broadcast(built.tx);
    return { txId: res.transaction_id, sealed: false, recipients: 0 };
  }

  // The first input seeds the target cohort the mempool checks coverage
  // against, and the request's secret.
  const seed = cohortSeed(selected[0].transaction_id, selected[0].index);
  const secret = deriveRequestSecret(wallet.privateKeyHex, seed);
  const schedule = keyScheduleAt(daa);
  for (let attempt = 0; ; attempt++) {
    onStep('providers');
    const providers = await providersOf(model);
    if (providers.cohort.length === 0) {
      throw new Error(`No miner is serving ${model.name} right now — nothing has been sent.`);
    }
    const recipientsHex = sealRecipients(seed, providers.cohort, providers.window);
    onStep('signing');
    const built = build(sealRequest({
      modelIdHex: model.idHex,
      maxTokens,
      rewardSompi,
      priorityFeeSompi: feeSompi,
      prompt: message,
      recipientsHex,
      secret,
      schedule,
      maxPayload: maxRequestPayloadLen(selected.length),
    }));
    onStep('broadcasting');
    let res;
    try {
      res = await api.broadcast(built.tx);
    } catch (e) {
      // A miner joined the cohort between the providers read and admission:
      // re-read it once and seal again (same inputs, same secret).
      if (attempt === 0 && /not sealed to \d+ of the \d+ escrow keys/.test(String(e?.message))) {
        await sleep(3000);
        continue;
      }
      throw e;
    }
    try {
      await addRequest(wallet, {
        id: res.transaction_id,
        seed: toHex(seed),
        schedule,
        model: model.key,
        maxTokens,
        rewardSompi,
        feeSompi,
        recipients: recipientsHex.length,
        prompt,
        ...(decision ? { decision } : {}),
        sentAt: Date.now(),
        ...(origin ? { origin } : {}),
        status: 'pending',
      });
    } catch (e) {
      // The request is on its way: reporting a failure now would invite a
      // second, paid submission. Only the in-wallet answer view is lost.
      console.warn('Could not record the sealed request', e);
    }
    return { txId: res.transaction_id, sealed: true, recipients: recipientsHex.length };
  }
}

/**
 * Look for the answer to one of this wallet's sealed requests. Every
 * recipient miner answers, each sealing under its own key; the first body
 * that opens wins. A body that does not open is a miner's plaintext note that
 * it could not read the request. Returns the record patch (a decision's
 * carries `scores` in place of `answer`), or null while still waiting.
 */
export async function checkAnswer(wallet, record) {
  let res;
  try {
    res = await api.inferenceResult(record.id);
  } catch {
    res = null; // not indexed yet, or the host has no indexer
  }
  const responses = Array.isArray(res?.sealed_responses) ? res.sealed_responses : [];
  const secret = deriveRequestSecret(wallet.privateKeyHex, hexBytes(record.seed, 36));
  const schedule = record.schedule ?? KEY_SCHEDULE_V1; // records from v0.7.0 carry no schedule: they are all schedule 1
  let note = null;
  for (const r of responses) {
    let body;
    try {
      body = hexBytes(r.body);
    } catch {
      continue;
    }
    try {
      const args = [secret, schedule, record.id, r.responder_pubkey, body];
      const result = record.decision
        ? { scores: decisionScores(openResponseBytes(...args), record.decision.options.length) }
        : { answer: openResponse(...args) };
      if (result.scores === null) {
        note = 'a decision answer that does not match the request';
        continue;
      }
      return { status: 'answered', ...result, responder: r.responder_pubkey, answeredAt: Date.now(), responses: responses.length };
    } catch {
      note = new TextDecoder().decode(body).slice(0, 300);
    }
  }
  if (Date.now() - record.sentAt > ANSWER_TIMEOUT_MS) return { status: 'failed', note };
  return null;
}
