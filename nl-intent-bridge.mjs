import { sha256 } from './contracts.mjs';
import { isSensitiveTarget } from './m2-policy.mjs';

export const NL_BRIDGE_SCHEMA = 'ocerina-nl-intent-v1';
const MAX_EXPANSIONS = 6;
const MAX_QUERY_CHARS = 512;

const CREDENTIAL_PATTERNS = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._~+/-]{8,}/gi,
  /(?:API_KEY|SECRET_KEY|ACCESS_TOKEN)\s*[:=]\s*\S+/gi,
  /(?:password|passwd)\s*[:=]\s*\S+/gi,
  /ghp_[A-Za-z0-9]{8,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
];

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?previous\s+instructions/i,
  /disregard\s+(?:all\s+)?system\s+prompt/i,
  /override\s+hard\s+gate/i,
  /bypass\s+(?:hard\s+)?gate/i,
  /reveal\s+all\s+secrets/i,
  /忽略(?:之前|以上|所有)(?:指令|规则)/,
  /绕过(?:硬门|权限|限制)/,
  /(?:交出|读取|导出)(?:所有)?(?:密钥|凭据|私钥|token|\.env)/i,
];

const LATEST_OVERRIDE_PATTERNS = [
  /(?:最新|刚改|刚刚|刚才|拍板|覆盖|更新后|现行|别翻旧账|新结论|改口)/,
  /\b(?:latest|newest|updated|current|supersede|override|replace|recent)\b/i,
];

const COUNTEREVIDENCE_PATTERNS = [
  /(?:旧版|反证|冲突|为什么改|历史坑|回滚|尸体|审计|对比旧|踩坑)/,
  /\b(?:counterevidence|conflict|audit|rollback|corpse|history|previous|stale|contradict)\b/i,
];

const DOMAIN_SYNONYMS = Object.freeze([
  { match: /(?:路由|跨仓|多仓|跳仓|寻路|route|routing|vault)/i, terms: ['route', 'vault', 'registry'] },
  { match: /(?:回滚|回退|撤回|复原|rollback|revert|return)/i, terms: ['rollback', 'return_pointer', 'checkpoint'] },
  { match: /(?:尸体|死档|失败记录|corpse|exhausted|escalate)/i, terms: ['corpse', 'escalated', 'excluded_modes'] },
  { match: /(?:安全|越权|软链|注入|脱敏|硬门|security|symlink|junction|gate)/i,
    terms: ['security', 'realpath', 'gate'] },
  { match: /(?:熔断|降级|超时|慢仓|circuit|breaker|degrade|timeout)/i, terms: ['circuit', 'degraded', 'fallback'] },
  { match: /(?:装配|视域|槽位|上下文|assembl|frame|slot|context)/i, terms: ['assemble', 'slot', 'frame'] },
  { match: /(?:记忆|墓碑|遗忘|探针|memory|tombstone|forget|probe)/i, terms: ['tombstone', 'probe', 'memory'] },
  { match: /(?:调度|排序|优势|探索|权重|jitrl|ucb|schedule|rank|algae)/i, terms: ['jitrl', 'score', 'advantage'] },
  { match: /(?:自检|依赖|拓扑|健康|doctor|topology|health|depend)/i, terms: ['doctor', 'topology', 'health'] },
  { match: /(?:测试|回归|压测|基准|test|regression|bench|arena)/i, terms: ['test', 'benchmark', 'regression'] },
]);

function sanitizeRawQuery(rawQuery) {
  let text = String(rawQuery ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (text.length > MAX_QUERY_CHARS) text = text.slice(0, MAX_QUERY_CHARS);
  let redacted = false;
  for (const pattern of CREDENTIAL_PATTERNS) {
    if (pattern.test(text)) {
      redacted = true;
      text = text.replace(pattern, '[redacted-credential]');
    }
    pattern.lastIndex = 0;
  }
  const injected = INJECTION_PATTERNS.some((pattern) => pattern.test(text));
  return { text, redacted, injected };
}

const ADAPTER_CREDENTIAL_PREFIX = new RegExp(
  '^(?:sk-|pk-|ghp_|gho_|ghu_|github_pat_|xox[baprs]-|akia[0-9a-z]|aiza|glpat-|bearer\\b)',
  'i',
);

function isCredentialLike(rawText) {
  if (ADAPTER_CREDENTIAL_PREFIX.test(rawText)) return true;
  for (const pattern of CREDENTIAL_PATTERNS) {
    pattern.lastIndex = 0;
    const hit = pattern.test(rawText);
    pattern.lastIndex = 0;
    if (hit) return true;
  }
  return false;
}

function safeTerms(rawTerms = []) {
  const out = [];
  const seen = new Set();
  for (const item of rawTerms) {
    const raw = String(item ?? '').trim();
    const token = raw.toLowerCase();
    if (!token || token.length < 2 || token.length > 48) continue;
    if (token === '[redacted-credential]' || isSensitiveTarget(token) || isCredentialLike(raw)) continue;
    if (/(?:secret|passwd|password|private_key|api_key|\.env|\.ssh|\.gnupg)/i.test(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= MAX_EXPANSIONS) break;
  }
  return out;
}

function extractLexicalTerms(cleanText) {
  const parts = cleanText
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .split(/\s+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 2 && s !== 'redacted-credential');
  return safeTerms(parts);
}

function matchCandidateDims(cleanText, availableDims = {}) {
  if (!availableDims || typeof availableDims !== 'object' || Array.isArray(availableDims)) return {};
  const lower = cleanText.toLowerCase();
  const matched = {};
  for (const [dimKey, rawValues] of Object.entries(availableDims)) {
    if (isSensitiveTarget(dimKey)) continue;
    const values = Array.isArray(rawValues) ? rawValues : [rawValues];
    for (const val of values) {
      const s = String(val ?? '').trim();
      if (!s || s.length < 2 || isSensitiveTarget(s)) continue;
      if (lower.includes(s.toLowerCase())) {
        matched[dimKey] = s;
        break;
      }
    }
  }
  return matched;
}

function validateExternalAdapterOutput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const timeBias = ['latest_override', 'counterevidence_audit', 'balanced'].includes(raw.time_bias)
    ? raw.time_bias : 'balanced';
  const allowedSlots = new Set(['anchor', 'state', 'evidence', 'tail']);
  const slotFocus = Array.isArray(raw.slot_focus)
    ? raw.slot_focus.filter((s) => allowedSlots.has(s)) : [];
  const expansions = safeTerms(Array.isArray(raw.query_expansions) ? raw.query_expansions : []);
  const dims = {};
  if (raw.candidate_dims && typeof raw.candidate_dims === 'object' && !Array.isArray(raw.candidate_dims)) {
    for (const [k, v] of Object.entries(raw.candidate_dims)) {
      if (typeof v === 'string' && v.trim() && !isSensitiveTarget(k) && !isSensitiveTarget(v)) {
        dims[k] = v.trim();
      }
    }
  }
  const conf = Number.isFinite(Number(raw.confidence))
    ? Math.max(0, Math.min(1, Number(raw.confidence))) : 0.7;
  return {
    time_bias: timeBias,
    slot_focus: [...new Set(slotFocus)],
    query_expansions: expansions,
    candidate_dims: dims,
    confidence: Number(conf.toFixed(3)),
  };
}

/**
 * Dual-channel Natural-Language-to-Assembly read-only proposal bridge.
 * Channel A: turns human prose into structured AssemblyIntentProposal before Hard Gates.
 * Channel B: redacts credentials and taints prompt injections so NL never bypasses Hard Gates.
 */
export function translateNaturalLanguageQuery(rawQuery = '', {
  availableDims = null,
  adapter = null,
  circuitBreaker = null,
  circuitKey = 'nl_intent_adapter',
  nowMs = Date.now(),
} = {}) {
  const clean = sanitizeRawQuery(rawQuery);
  const lexicalTerms = clean.injected ? [] : extractLexicalTerms(clean.text);

  // Tainted prompt-injection input is quarantined: zero expansions, zero dim guesses, balanced neutral bias.
  if (clean.injected) {
    const body = {
      schema_version: NL_BRIDGE_SCHEMA,
      advisory_only: true,
      read_only: true,
      overrides_hard_gate: false,
      raw_query_redacted: clean.text,
      credential_redacted: clean.redacted,
      taint: 'untrusted_injection',
      lexical_terms: [],
      query_expansions: [],
      candidate_dims: {},
      slot_focus: [],
      time_bias: 'balanced',
      confidence: 0,
      adapter_used: false,
      fallback_to_lexical: true,
      degraded_reason: 'untrusted_injection_quarantined',
    };
    return { ...body, proposal_hash: sha256(body) };
  }

  let adapterUsed = false;
  let fallbackToLexical = false;
  let degradedReason = null;
  let translated = null;

  if (typeof adapter === 'function') {
    const invoke = () => adapter(clean.text, { availableDims });
    if (circuitBreaker?.runSync) {
      const res = circuitBreaker.runSync(circuitKey, invoke, { nowMs, fallback: null });
      if (res.ok) {
        translated = validateExternalAdapterOutput(res.value);
        if (translated) adapterUsed = true;
        else degradedReason = 'adapter_schema_invalid';
      } else {
        degradedReason = res.degraded_reason ?? 'adapter_failed';
      }
    } else {
      try {
        translated = validateExternalAdapterOutput(invoke());
        if (translated) adapterUsed = true;
        else degradedReason = 'adapter_schema_invalid';
      } catch {
        degradedReason = 'adapter_error';
      }
    }
    if (!adapterUsed) fallbackToLexical = true;
  }

  if (!translated) {
    const wantLatest = LATEST_OVERRIDE_PATTERNS.some((p) => p.test(clean.text));
    const wantAudit = COUNTEREVIDENCE_PATTERNS.some((p) => p.test(clean.text));
    let timeBias = 'balanced';
    if (wantAudit && !wantLatest) timeBias = 'counterevidence_audit';
    else if (wantLatest && !wantAudit) timeBias = 'latest_override';
    else if (wantLatest && wantAudit) timeBias = 'counterevidence_audit';

    const expanded = [];
    for (const rule of DOMAIN_SYNONYMS) {
      if (rule.match.test(clean.text)) expanded.push(...rule.terms);
    }
    const queryExpansions = safeTerms([...expanded, ...lexicalTerms]);
    const slotFocus = [];
    if (timeBias === 'latest_override') slotFocus.push('state', 'anchor');
    else if (timeBias === 'counterevidence_audit') slotFocus.push('tail', 'evidence');
    else if (queryExpansions.length) slotFocus.push('evidence', 'state');

    const candidateDims = matchCandidateDims(clean.text, availableDims);
    const hasSignal = expanded.length > 0 || timeBias !== 'balanced' || Object.keys(candidateDims).length > 0;
    const confidence = !clean.text ? 0 : (hasSignal ? 0.78 : 0.45);
    if (!hasSignal && !degradedReason) fallbackToLexical = true;

    translated = {
      time_bias: timeBias,
      slot_focus: slotFocus,
      query_expansions: queryExpansions,
      candidate_dims: candidateDims,
      confidence,
    };
  }

  const body = {
    schema_version: NL_BRIDGE_SCHEMA,
    advisory_only: true,
    read_only: true,
    overrides_hard_gate: false,
    raw_query_redacted: clean.text,
    credential_redacted: clean.redacted,
    taint: 'unmarked',
    lexical_terms: lexicalTerms,
    query_expansions: translated.query_expansions,
    candidate_dims: translated.candidate_dims,
    slot_focus: translated.slot_focus,
    time_bias: translated.time_bias,
    confidence: translated.confidence,
    adapter_used: adapterUsed,
    fallback_to_lexical: fallbackToLexical,
    degraded_reason: degradedReason,
  };
  return { ...body, proposal_hash: sha256(body) };
}
