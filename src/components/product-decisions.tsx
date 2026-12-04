"use client";
import type { Plan } from "@/lib/types";
import { useUiLanguage } from "@/lib/ui-text";

export function ProductDecisions({ plan }: { plan: Plan }) {
  const en = useUiLanguage() === "en";
  const spec = plan.productSpec;
  if (!spec) return null;
  const label = (english: string, indonesian: string) => (en ? english : indonesian);
  const list = (items: string[]) => (
    <ul className="list-disc space-y-2 pl-5 text-slate-300">
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );

  return (
    <div className="space-y-8 text-sm leading-relaxed text-slate-300">
      <section className="rounded-xl border border-white/[.07] bg-white/[.02] p-4 sm:p-5">
        <h3 className="text-sm font-semibold text-white">{label("Problem and target actors", "Masalah dan aktor pengguna")}</h3>
        <p className="mt-2 text-slate-300">{spec.problem}</p>
        {spec.audiences.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {spec.audiences.map((actor, index) => (
              <span
                key={`${actor}-${index}`}
                className="rounded-md border border-white/[.1] bg-white/[.03] px-2.5 py-1 text-xs text-slate-300"
              >
                {actor}
              </span>
            ))}
          </div>
        )}
      </section>

      <section>
        <h3 className="mb-2.5 text-sm font-semibold text-white">{label("Intended outcomes", "Hasil yang dituju")}</h3>
        {list(spec.outcomes)}
      </section>

      {(spec.entities.length > 0 || spec.states.length > 0) && (
        <section className="space-y-4">
          <h3 className="text-sm font-semibold text-white">
            {label("Domain entities and state lifecycles", "Entitas domain dan siklus status")}
          </h3>
          {spec.entities.length > 0 && (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {spec.entities.map((entity) => (
                <div
                  key={entity.name}
                  className="min-w-0 rounded-xl border border-white/[.07] bg-white/[.02] p-3.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-white">{entity.name}</span>
                    <span className="font-mono text-[11px] text-slate-400">
                      {entity.fields.length} {label("fields", "kolom")}
                    </span>
                  </div>
                  {entity.fields.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {entity.fields.map((field, idx) => (
                        <span
                          key={`${entity.name}-${field}-${idx}`}
                          className="rounded border border-white/[.08] bg-black/30 px-2 py-0.5 font-mono text-[11px] text-slate-300"
                        >
                          {field}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {spec.states.length > 0 && (
            <div className="space-y-2.5">
              {spec.states.map((state) => (
                <div
                  key={state.entity}
                  className="min-w-0 rounded-xl border border-white/[.07] bg-white/[.015] px-3.5 py-3"
                >
                  <p className="font-mono text-xs font-semibold text-slate-200">
                    {state.entity} <span className="font-normal text-slate-400">({label("lifecycle", "siklus status")})</span>
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {state.values.map((val, idx) => (
                      <span key={`${state.entity}-${val}-${idx}`} className="inline-flex items-center gap-1.5">
                        <span className="rounded-md border border-[#74FA6A]/25 bg-[#74FA6A]/[.06] px-2 py-0.5 font-mono text-[11px] text-slate-200">
                          {val}
                        </span>
                        {idx < state.values.length - 1 && (
                          <span aria-hidden className="font-mono text-xs text-slate-500">
                            {"->"}
                          </span>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <section>
        <h3 className="mb-3 text-sm font-semibold text-white">
          {label("Scope and requirement traceability", "Cakupan dan penelusuran kebutuhan")}
        </h3>
        <ol className="divide-y divide-white/10 rounded-xl border border-white/[.07] bg-white/[.015] px-4">
          {spec.requirements.map((requirement) => {
            const owningPhase = plan.features.find((f) => f.requirementIds?.includes(requirement.id))?.title;
            return (
              <li key={requirement.id} className="py-3.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded border border-[#74FA6A]/25 bg-[#74FA6A]/[.06] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#74FA6A]">
                    {requirement.id}
                  </span>
                  <span className="rounded border border-white/[.1] px-1.5 py-0.5 font-mono text-[10px] uppercase text-slate-300">
                    {requirement.priority}
                  </span>
                  {requirement.verification.length > 0 && (
                    <span className="font-mono text-[11px] text-slate-400">
                      {label("Verify", "Uji")}: {requirement.verification.join(", ")}
                    </span>
                  )}
                </div>
                <p className="mt-1.5 text-slate-200">{requirement.statement}</p>
                <p className="mt-1 text-xs text-slate-400">
                  {label("Owning phase", "Fase pemilik")}: {owningPhase ?? label("Unassigned", "Belum ditetapkan")}
                  {requirement.dependsOn.length > 0
                    ? ` · ${label("Depends on", "Prasyarat")}: ${requirement.dependsOn.join(", ")}`
                    : ""}
                </p>
              </li>
            );
          })}
        </ol>
      </section>

      {spec.outOfScope.length > 0 && (
        <section>
          <h3 className="mb-2 text-sm font-semibold text-white">{label("Explicit exclusions", "Pengecualian eksplisit")}</h3>
          {list(spec.outOfScope)}
        </section>
      )}

      <section>
        <h3 className="mb-3 text-sm font-semibold text-white">
          {label("Decisions and open questions", "Keputusan dan pertanyaan terbuka")}
        </h3>
        <dl className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {spec.decisions.map((decision) => (
            <div key={decision.id} className="min-w-0 rounded-xl border border-white/[.07] bg-white/[.02] p-3.5">
              <dt className="flex flex-wrap items-center gap-2 font-medium text-white">
                <span className="font-mono text-[11px] text-slate-400">{decision.id}</span>
                <span>{decision.topic}</span>
                <span className="rounded border border-white/[.12] px-1.5 py-0.5 font-mono text-[10px] uppercase text-slate-300">
                  {label(decision.status, { confirmed: "dikonfirmasi", proposed: "usulan", open: "terbuka" }[decision.status])}
                </span>
              </dt>
              <dd className="mt-1.5 text-slate-300">{decision.value}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-semibold text-white">{label("Success measurement", "Pengukuran keberhasilan")}</h3>
        <dl className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {spec.metrics.map((metric) => (
            <div key={metric.name} className="min-w-0 rounded-xl border border-white/[.07] bg-white/[.02] p-3.5">
              <dt className="font-medium text-white">{metric.name}</dt>
              <dd className="mt-1.5 space-y-1 text-slate-300">
                <p>{metric.definition}</p>
                <p className="text-xs text-slate-400">{metric.measurement}</p>
                <p className="text-xs font-medium text-slate-200">
                  {label("Target", "Target")}: {metric.target}
                </p>
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-semibold text-white">{label("Risks and owners", "Risiko dan penanggung jawab")}</h3>
        <dl className="space-y-3">
          {spec.risks.map((risk) => (
            <div key={risk.risk} className="rounded-xl border border-white/[.07] bg-white/[.02] p-3.5">
              <dt className="font-medium text-white">{risk.risk}</dt>
              <dd className="mt-1 text-slate-300">
                <p>{risk.mitigation}</p>
                <p className="mt-1 font-mono text-xs text-slate-400">
                  {label("Owner", "Penanggung jawab")}: {risk.owner}
                </p>
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
        <section className="rounded-xl border border-white/[.07] bg-white/[.015] p-4">
          <h3 className="mb-2 text-sm font-semibold text-white">{label("Rollout", "Peluncuran")}</h3>
          {list(spec.rollout.stages)}
        </section>
        <section className="rounded-xl border border-white/[.07] bg-white/[.015] p-4">
          <h3 className="mb-2 text-sm font-semibold text-white">{label("Release checks", "Pemeriksaan rilis")}</h3>
          {list(spec.rollout.releaseChecks)}
        </section>
        <section className="rounded-xl border border-white/[.07] bg-white/[.015] p-4">
          <h3 className="mb-2 text-sm font-semibold text-white">Rollback</h3>
          {list(spec.rollout.rollback)}
        </section>
      </div>
    </div>
  );
}
