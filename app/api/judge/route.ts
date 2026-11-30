import { NextResponse } from "next/server";
import { callJson } from "@/lib/llm";
import type { Claim, Judged, Metric, Verdict } from "@/lib/score";

export const runtime = "nodejs";
export const maxDuration = 60;

const SYSTEM = "You are an independent, skeptical ESG auditor. Use ONLY the metrics provided. Do not use outside knowledge. Return JSON only.";
const OK: Verdict[] = ["supported", "partial", "unsupported", "contradicted"];

function prompt(claims: Claim[], metrics: Metric[]) {
  return `Metrics reported in the same document:
${JSON.stringify(metrics.map((m) => ({ id: m.id, label: m.label, value: m.value, unit: m.unit, year: m.year })))}

Claims to check:
${JSON.stringify(claims.map((c) => ({ id: c.id, kind: c.kind, claim: c.text, quote: c.quote })))}

For each claim give a verdict:
- supported: the metrics directly show results consistent with the claim.
- partial: some relevant metrics exist but they are incomplete or only partly consistent.
- unsupported: no relevant metric, or the claim is too vague to test.
- contradicted: the metrics show the opposite of the claim.
Cite the metric ids you relied on. Reason must be under 30 words.
Return {"verdicts":[{"claimId":"c1","verdict":"partial","metricIds":["m3"],"reason":"..."}]}`;
}

export async function POST(req: Request) {
  try {
    const { claims, metrics } = (await req.json()) as { claims: Claim[]; metrics: Metric[] };
    if (!Array.isArray(claims) || !claims.length) return NextResponse.json({ verdicts: [] });
    const ids = new Set(metrics.map((m) => m.id));

    // Parallel chunks keep the slow step short.
    const chunks: Claim[][] = [];
    for (let i = 0; i < claims.length; i += 20) chunks.push(claims.slice(i, i + 14));
    // A different Groq model from the extractor keeps the check independent. Gemini is the fallback.
    const model = process.env.GROQ_JUDGE_MODEL || "openai/gpt-oss-120b";
    const results = await Promise.all(chunks.map((c) => callJson<{ verdicts?: Judged[] }>(SYSTEM, prompt(c, metrics), model)));
    const via: Record<string, number> = {};
    for (const r of results) via[r.via] = (via[r.via] ?? 0) + 1;

    const byId = new Map<string, Judged>();
    for (const r of results) for (const v of r.data.verdicts ?? []) byId.set(v.claimId, v);

    const verdicts: Judged[] = claims.map((c) => {
      const v = byId.get(c.id);
      if (!v || !OK.includes(v.verdict)) return { claimId: c.id, verdict: "unsupported", metricIds: [], reason: "The checker returned no valid verdict. Please review manually." };
      const metricIds = (v.metricIds ?? []).filter((id) => ids.has(id));
      // Code rule: "supported" must cite at least one real metric.
      if (v.verdict === "supported" && !metricIds.length) return { claimId: c.id, verdict: "partial", metricIds, reason: `Downgraded by code: no valid metric was cited. ${v.reason ?? ""}`.trim() };
      return { claimId: c.id, verdict: v.verdict, metricIds, reason: String(v.reason ?? "") };
    });
    return NextResponse.json({ verdicts, via });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Checking failed" }, { status: 500 });
  }
}
