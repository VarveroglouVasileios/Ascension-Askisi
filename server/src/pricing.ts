import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

interface ModelPrice {
  provider: string;
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
  source: string;
}
interface PricingFile {
  usdPerEur: number;
  models: Record<string, ModelPrice>;
}

const pricing: PricingFile = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../pricing.json', import.meta.url)), 'utf8'),
);

export interface Usage {
  inputTokens: number;
  /** Tokens απάντησης, μαζί με τυχόν thinking tokens (χρεώνονται ως output). */
  outputTokens: number;
  thinkingTokens?: number;
}

export interface Cost {
  usd: number;
  eur: number;
  calculation: string;
  priceSource: string;
}

export function computeCost(model: string, usage: Usage): Cost | null {
  const p = pricing.models[model];
  if (!p) return null;
  const inUsd = (usage.inputTokens * p.inputUsdPerMTok) / 1_000_000;
  const outUsd = (usage.outputTokens * p.outputUsdPerMTok) / 1_000_000;
  const usd = inUsd + outUsd;
  const eur = usd / pricing.usdPerEur;
  const calculation =
    `${usage.inputTokens} in × $${p.inputUsdPerMTok}/1M = $${inUsd.toFixed(6)}; ` +
    `${usage.outputTokens} out × $${p.outputUsdPerMTok}/1M = $${outUsd.toFixed(6)}; ` +
    `σύνολο $${usd.toFixed(6)} ÷ ${pricing.usdPerEur} $/€ = €${eur.toFixed(6)}`;
  return { usd, eur, calculation, priceSource: p.source };
}
