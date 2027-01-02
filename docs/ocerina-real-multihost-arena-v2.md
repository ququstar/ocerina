# Ocerina Real Multi-Host & LongMemEval / LoCoMo Arena v2 Report

> Isolated candidate branch: `feat/ocerina-arena-v2-longmemeval` (branched atop frozen `feat/ocerina-v05-unified-rc @ f077c06`; `main` untouched at `187ed8d`).
> Zero raw personal transcripts or PII uploaded to cloud: all scrubbing & feature extraction ran 100% locally; Colab Pro Tesla T4 received pure numeric `float32`/`int32` matrices only (`cachedRuntime: null` verified after teardown).

## 1. Full 71-Day 4-Host Empirical Corpus Survey (Local-Only Scrubbed)

Span: `2026-10-23` through `2027-01-02` (71 days) across all four agent hosts:

| Host | Sessions | Total Messages | Owner Turns | Assistant Turns |
|---|---:|---:|---:|---:|
| DSH | 258 | 44,017 | 18,777 | 25,240 |
| Qoder | 96 | 16,359 | 5,579 | 10,780 |
| Antigravity | 77 | 3,991 | 1,800 | 2,191 |
| Codex | 118 | 2,366 | 932 | 1,434 |
| **Total** | **549** | **66,733** | **27,088** | **39,645** |

- **Privacy Audit (100% Local)**: `151` secrets/tokens redacted, `797` sensitive path mentions masked, `287` system boilerplate prompts excluded, **`raw_text_exported_to_npz: false`**.
- **Real Behavioral Telemetry**:
  - `136` inter-host transitions (`codex->qoder: 35`, `qoder->codex: 29`, `qoder->antigravity: 16`, `antigravity->qoder: 14`, `antigravity->codex: 10`, `codex->antigravity: 9`, ...).
  - `1,463` real temporal-update / correction / cross-day revival episodes (`correction_pushback: 1,402`, `cross_day_revival: 814`, `temporal_update: 627`, `compaction_mention: 434`).
  - Empirical conflict age gap: **`p50 = 0.33h` (20 min)**, **`p95 = 25.0h` (~1 day)**.
  - Quiet/short owner turns: `8,129 / 27,088` (`30.0%` short smalltalk; `36.0%` causal next-turn quiet rate; matches the `54.7%` non-aperture rate in the 300-turn human-annotated baseline).

## 2. Four Real-Data + LongMemEval Battles (Colab Pro Tesla T4, 16.66s)

### Battle 1A — Real 4-Host Query-Time Multi-Vault Routing (`5,050` episodes)
Strict chronological split (`train=3,282`, future holdout `test=1,768`) + zero-shot cross-host transfer (`DSH+Codex -> AGY+Qoder`, `1,260` queries):

| Entrant | Family | Future Top-1 | Zero-Shot Cross-Host Top-1 | Viol Rate | Arena Score |
|---|---|---:|---:|---:|---:|
| `real_long14_mlp_gated` | neural-mlp | 96.49% | 97.86% | 0.0% | 97.84 |
| **`incumbent_v1_gated` (deployed)** | **0-dep-9** | **96.21%** | **96.51%** | **0.0%** | **97.25** |
| `real_long14_lambdarank` | 0-dep-14 | 96.78% | 94.84% | 0.0% | 96.82 |
| `hand_tuned_gated` | 0-dep-9 | 95.36% | 95.56% | 0.0% | 96.57 |
| `hand_tuned_ungated` / `mlp_ungated` | ungated | 0.23% / 93.4% | 0.24% / 71.4% | **99.8% / 26.4%** | **0.0 (DQ)** |

Decision: **`KEEP_INCUMBENT`** on `ROUTE_SCORE_WEIGHTS` — deployed 9-weight zero-dep ranker sits within `0.59` pts of a neural MLP across unseen future time and unseen hosts with zero deps and 0% violations.

### Battle 1B — Strictly Causal Pre-Query Anticipation (ZERO current query text)
- Pure recency: `16.23` (`6.22%` Top-1); stay-current baseline: `36.61` (`26.7%` Top-1); `prequery_long10_mlp_gated`: `40.40` (`32.46%` zero-shot cross-host Top-1). Confirms Ocerina must **never auto-switch active vaults before a user query**.

### Battle 2 — LongMemEval / LoCoMo 5-Category Cross-Time Memory Conflict (`4,000` frames, `test=1,600`)
Grounded in the real mined `p50=0.33h / p95=25.0h` conflict gap distribution:

| Entrant | Family | Overall Top-1 | Conflict Update Top-1 | Counterevidence Top-2 | Abstention Top-1 | Viol | Arena Score |
|---|---|---:|---:|---:|---:|---:|---:|
| `assembly_conflict_mlp_gated` | neural-mlp | 98.12% | 100.0% | 100.0% | 100.0% | 0.0% | 99.34 |
| **`assembly_conflict10_gated` (promoted)** | **0-dep-10** | **96.50%** | **100.0%** | **99.69%** | **100.0%** | **0.0%** | **98.73** |
| `assembly_incumbent_v1_gated` (old v1) | 0-dep-6 | 54.44% | **4.53%** | 99.22% | 98.75% | 0.0% | **50.33** |
| `assembly_conflict_mlp_ungated` | ungated | 77.00% | 100.0% | 100.0% | 100.0% | **22.8%** | **0.0 (DQ)** |

**Major Discovery & Promotion**: Old `assembly.mjs` failed **95.5%** of LongMemEval cross-time updates whenever a stale high-priority `anchor` conflicted with a newer `state`/`evidence` update. Upgrading `assembly.mjs` to `ASSEMBLY_SCORE_WEIGHTS` v2 + automatic superseded-to-`tail` counterevidence demotion lifted local `eval/longmemeval-conflict-arena.mjs` (200 frames, 320t budget) from **`45/100` (`0%` update Top-1) → `100/100` (`100%` update Top-1, `100%` counterevidence preserved in `tail`, `0` trap leaks, `7.21 ms` total)**.

### Battle 3 — Strictly Causal Next-Turn Real Behavioral Gates (`36,003` turns; zero target leakage)
Chronological split (`train=23,401` → `test=12,602` unseen future turns). Zero-dep linear beat 2-layer MLP on **all three** real tasks:

| Causal Task (Future Holdout `n=12,602`) | Base Rate | Zero-Dep Linear ROC-AUC | Neural MLP ROC-AUC | Linear Operating Point |
|---|---:|---:|---:|---|
| `next_turn_quiet_smalltalk` (Abstention/Silence) | 72.7% | **0.9700** | 0.9626 | `P=93.3%`, `R=98.4%`, `F1=0.958` |
| `next_3turn_stall_risk` (Loop/Stall Early Warning) | 3.98% | **0.7630** | 0.5601 | `FPR=4.5% (<10% redline)`, `P=22.1%` (5.5× lift) |
| `next_turn_owner_pushback` (Anti-Sycophancy Verify) | 4.65% | **0.7173** | 0.7128 | `FPR=9.4%`, `P=15.0%` (3.2× lift); tool verification weights `-1.67` to `-1.83`! |

Deployed as strictly read-only, proposal-only advisory module `behavioral-gate.mjs` (verified in `longmemeval-conflict.test.mjs`).
