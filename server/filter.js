// Content filter: the pure rules and model live in filter-core.js (shared with the iPhone app); this adds
// the learned weights stored in the database and the online learning update.
import { getKV, setKV } from "./db.js";
import { sigmoid } from "./text.js";
import { FEATURES, PRIOR, extractFeatures, thresholds, classify as classifyWith, _test } from "./filter-core.js";

export { FEATURES, extractFeatures, thresholds, _test };

export function getModel() {
  return { ...PRIOR, ...getKV("filter_model", {}) };
}

/** Scores a feature vector with the learned model. Disabled categories are ignored. Returns {score, label, reasons}. */
export function classify(features, settings) {
  return classifyWith(features, settings, getModel());
}

/**
 * Online logistic-regression update. y = 1 means "unwanted" (Not interested), 0 means "wanted"
 * (liked, saved, read for a long time). Weights stay near their priors via L2 shrinkage.
 */
export function learnFilter(features, y, rate = 0.2) {
  const w = getModel();
  let z = w.bias;
  for (const k of FEATURES) z += (w[k] ?? 0) * (features[k] || 0);
  const err = y - sigmoid(z);
  const learned = getKV("filter_model", {});
  const upd = (k, x) => {
    const cur = w[k] ?? 0;
    const next = cur + rate * err * x - 0.01 * (cur - (PRIOR[k] ?? 0));
    learned[k] = Math.max(-8, Math.min(8, next));
  };
  upd("bias", 0.3);
  for (const k of FEATURES) if (features[k]) upd(k, features[k]);
  setKV("filter_model", learned);
}
