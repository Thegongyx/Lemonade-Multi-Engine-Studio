import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { X, Save, Wand2, RotateCcw, Eraser, Sparkles } from "lucide-react";
import { api, type EngineInfo, type EngineParam } from "../api";
import ParamsModal from "./ParamsModal";
import { defaultEnvFor } from "../engineDefaultEnv";
import { useConfirmDialog } from "./ConfirmDialog";

export function driverBadgeClass(driver: string): string {
  if (driver === "gufo") return "tag badge-driver-gufo";
  if (driver === "halowin") return "tag badge-driver-halowin";
  return "tag badge-driver-llamacpp";
}

export function driverLabel(driver: string): string {
  if (driver === "gufo") return "gufo";
  if (driver === "halowin") return "halowin";
  return "llama.cpp";
}

function mergeFlags(existing: string, added: EngineParam[]): string {
  const base = existing.trim();
  const additions: string[] = [];
  for (const p of added) {
    // Avoid duplicating an exact flag token already present in base.
    const escaped = p.flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(^|\\s)${escaped}(\\s|=|$)`);
    if (re.test(base)) continue;
    const def = p.default != null ? String(p.default).trim() : "";
    if (p.type === "bool" || !def || def === "false" || def === "null") {
      additions.push(p.flag);
    } else {
      additions.push(`${p.flag} ${def}`);
    }
  }
  if (additions.length === 0) return base;
  return base ? `${base} ${additions.join(" ")}` : additions.join(" ");
}

export default function ModelConfigModal({
  modelId,
  engines,
  recipe,
  onClose,
  onSaved,
}: {
  modelId: string;
  engines: EngineInfo[];
  recipe?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const effectiveRecipe = recipe || "llamacpp";
  const isLlama = effectiveRecipe === "llamacpp";
  const engineRecipe = (e: EngineInfo) => e.recipe || "llamacpp";
  const compatibleEngines = useMemo(
    () => engines.filter((e) => engineRecipe(e) === effectiveRecipe),
    [engines, effectiveRecipe],
  );

  const [tab, setTab] = useState<"engine" | "lifecycle">("engine");
  const [engine, setEngine] = useState("");
  const [ctxSize, setCtxSize] = useState("");
  const [defaultCtxSize, setDefaultCtxSize] = useState("");

  // Per-driver isolated state so switching engines never loses unsaved edits.
  const [llamacppArgs, setLlamacppArgs] = useState("");
  const [llamacppEnv, setLlamacppEnv] = useState("");
  const [envDirty, setEnvDirty] = useState(false);

  const [gufoThink, setGufoThink] = useState("");
  const [gufoSessions, setGufoSessions] = useState("");
  const [gufoArgs, setGufoArgs] = useState("");

  const [halowinParallel, setHalowinParallel] = useState("");
  const [halowinReasoningEffort, setHalowinReasoningEffort] = useState("");
  const [halowinKvType, setHalowinKvType] = useState("");
  const [halowinKvPoolTokens, setHalowinKvPoolTokens] = useState("");
  const [halowinPrefillChunk, setHalowinPrefillChunk] = useState("");
  const [halowinMtpGamma, setHalowinMtpGamma] = useState("");
  const [halowinMoeA4, setHalowinMoeA4] = useState("");
  const [halowinEngineArgs, setHalowinEngineArgs] = useState("");
  const [halowinArgs, setHalowinArgs] = useState("");

  // Lifecycle state
  const [evictOnIdle, setEvictOnIdle] = useState<"" | "true" | "false">("");
  const [evictOnPressure, setEvictOnPressure] = useState<"" | "true" | "false">("");
  const [evictIdle, setEvictIdle] = useState("");
  const [downsizeIdle, setDownsizeIdle] = useState("");
  const [evictWeight, setEvictWeight] = useState("");
  const [lifecycleDefaults, setLifecycleDefaults] = useState({ evict: "300", downsize: "60", weight: "1.0" });

  const [loading, setLoading] = useState(true);
  const [showParams, setShowParams] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const { confirm, ConfirmHost } = useConfirmDialog();

  const selected = useMemo(
    () => engines.find((e) => e.id === engine),
    [engines, engine],
  );
  const effectiveDriver =
    effectiveRecipe === "halowin"
      ? "halowin"
      : selected?.driver || "llamacpp";

  const populateFromResponse = useCallback(
    (res: Record<string, unknown>) => {
      const r = res as {
        effective?: Record<string, unknown>;
        saved?: Record<string, unknown>;
        defaults?: Record<string, unknown>;
      };
      const eff = r.effective ?? r.saved ?? {};
      const saved = r.saved ?? {};
      const dflt = r.defaults ?? {};

      let eng = String(eff.llamacpp_engine ?? "");
      if (eng && !engines.some((e) => e.id === eng && engineRecipe(e) === effectiveRecipe)) {
        eng = "";
      }
      if (!eng && !isLlama) {
        const own = engines.find((e) => engineRecipe(e) === effectiveRecipe);
        if (own) eng = own.id;
      }
      setEngine(eng);

      const cs = saved.ctx_size !== undefined ? Number(saved.ctx_size) : Number(eff.ctx_size);
      // Show effective ctx_size when saved is set, else show the resolved default as placeholder.
      setCtxSize(saved.ctx_size !== undefined && Number.isFinite(cs) && cs > 0 ? String(cs) : "");
      const defCs = Number(dflt.ctx_size ?? eff.ctx_size);
      setDefaultCtxSize(Number.isFinite(defCs) && defCs > 0 ? String(defCs) : "");

      setLlamacppArgs(String(eff.llamacpp_args ?? ""));
      const savedEnv = String(saved.llamacpp_env ?? eff.llamacpp_env ?? "");
      if (savedEnv.trim() !== "") {
        setLlamacppEnv(savedEnv);
        setEnvDirty(true);
      } else {
        setLlamacppEnv(defaultEnvFor(eng));
        setEnvDirty(false);
      }

      setGufoThink(String(saved.gufo_think ?? eff.gufo_think ?? ""));
      setGufoSessions(String(saved.gufo_sessions ?? eff.gufo_sessions ?? ""));
      setGufoArgs(String(saved.gufo_args ?? eff.gufo_args ?? ""));

      setHalowinParallel(String(saved.halowin_parallel ?? eff.halowin_parallel ?? ""));
      setHalowinReasoningEffort(String(saved.halowin_reasoning_effort ?? eff.halowin_reasoning_effort ?? ""));
      setHalowinKvType(String(saved.halowin_kv_type ?? eff.halowin_kv_type ?? ""));
      setHalowinKvPoolTokens(String(saved.halowin_kv_pool_tokens ?? eff.halowin_kv_pool_tokens ?? ""));
      setHalowinPrefillChunk(String(saved.halowin_prefill_chunk ?? eff.halowin_prefill_chunk ?? ""));
      setHalowinMtpGamma(String(saved.halowin_mtp_gamma ?? eff.halowin_mtp_gamma ?? ""));
      setHalowinMoeA4(String(saved.halowin_moe_a4 ?? eff.halowin_moe_a4 ?? ""));
      setHalowinEngineArgs(String(saved.halowin_engine_args ?? eff.halowin_engine_args ?? ""));
      setHalowinArgs(String(saved.halowin_args ?? eff.halowin_args ?? ""));

      const pickSwitch = (specific: unknown): "" | "true" | "false" => {
        if (specific === true) return "true";
        if (specific === false) return "false";
        if (saved.auto_evict === true) return "true";
        if (saved.auto_evict === false) return "false";
        return "";
      };
      setEvictOnIdle(pickSwitch(saved.evict_on_idle));
      setEvictOnPressure(pickSwitch(saved.evict_on_pressure));
      setEvictIdle(saved.evict_idle_timeout != null ? String(saved.evict_idle_timeout) : "");
      setDownsizeIdle(saved.downsize_idle_timeout != null ? String(saved.downsize_idle_timeout) : "");
      setEvictWeight(saved.evict_weight_factor != null ? String(saved.evict_weight_factor) : "");
      setLifecycleDefaults({
        evict: dflt.evict_idle_timeout != null ? String(dflt.evict_idle_timeout) : "300",
        downsize: dflt.downsize_idle_timeout != null ? String(dflt.downsize_idle_timeout) : "60",
        weight: dflt.evict_weight_factor != null ? String(dflt.evict_weight_factor) : "1.0",
      });
    },
    [engines, effectiveRecipe, isLlama],
  );

  const loadOptions = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await api.modelOptions(modelId);
      populateFromResponse(res);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [modelId, populateFromResponse]);

  useEffect(() => {
    loadOptions();
  }, [loadOptions]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !showParams) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, showParams]);

  const handleEngineChange = (chosen: string) => {
    setEngine(chosen);
    if (!envDirty) {
      setLlamacppEnv(defaultEnvFor(chosen));
    }
  };

  const handleAddParams = (params: EngineParam[]) => {
    setLlamacppArgs((prev) => mergeFlags(prev, params));
  };

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      const evictN = evictIdle.trim() === "" ? null : Number(evictIdle);
      const downN = downsizeIdle.trim() === "" ? null : Number(downsizeIdle);
      const weightN = evictWeight.trim() === "" ? null : Number(evictWeight);
      if (
        (evictN !== null && (!Number.isFinite(evictN) || evictN <= 0)) ||
        (downN !== null && (!Number.isFinite(downN) || downN <= 0)) ||
        (weightN !== null && (!Number.isFinite(weightN) || weightN <= 0))
      ) {
        setError(t("models.lifecycleInvalid"));
        setTab("lifecycle");
        return;
      }

      const payload: Record<string, unknown> = {
        ctx_size: ctxSize.trim() === "" ? null : Number(ctxSize),
        evict_on_idle: evictOnIdle === "" ? null : evictOnIdle === "true",
        evict_on_pressure: evictOnPressure === "" ? null : evictOnPressure === "true",
        auto_evict: null,
        evict_idle_timeout: evictN,
        downsize_idle_timeout: downN,
        evict_weight_factor: weightN,
      };

      if (isLlama) {
        payload.llamacpp_engine = engine || null;
        payload.llamacpp_env = llamacppEnv.trim() === "" ? null : llamacppEnv;
      }

      if (effectiveDriver === "llamacpp") {
        payload.llamacpp_args = llamacppArgs.trim() === "" ? null : llamacppArgs.trim();
      } else if (effectiveDriver === "gufo") {
        payload.gufo_think = gufoThink.trim() === "" ? null : gufoThink.trim();
        payload.gufo_sessions = gufoSessions.trim() === "" ? null : gufoSessions.trim();
        payload.gufo_args = gufoArgs.trim() === "" ? null : gufoArgs.trim();
      } else if (effectiveDriver === "halowin") {
        payload.halowin_parallel = halowinParallel.trim() === "" ? null : halowinParallel.trim();
        payload.halowin_reasoning_effort = halowinReasoningEffort.trim() === "" ? null : halowinReasoningEffort.trim();
        payload.halowin_kv_type = halowinKvType.trim() === "" ? null : halowinKvType.trim();
        payload.halowin_kv_pool_tokens = halowinKvPoolTokens.trim() === "" ? null : halowinKvPoolTokens.trim();
        payload.halowin_prefill_chunk = halowinPrefillChunk.trim() === "" ? null : halowinPrefillChunk.trim();
        payload.halowin_mtp_gamma = halowinMtpGamma.trim() === "" ? null : halowinMtpGamma.trim();
        payload.halowin_moe_a4 = halowinMoeA4.trim() === "" ? null : halowinMoeA4.trim();
        payload.halowin_engine_args = halowinEngineArgs.trim() === "" ? null : halowinEngineArgs.trim();
        payload.halowin_args = halowinArgs.trim() === "" ? null : halowinArgs.trim();
      }

      const saved = await api.saveModelOptions(modelId, payload);
      populateFromResponse(saved as unknown as Record<string, unknown>);
      setToast(t("models.saved"));
      onSaved();
      setTimeout(() => setToast(""), 1600);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    const ok = await confirm({
      title: t("models.resetTitle"),
      message: t("models.confirmReset", { name: modelId }),
      confirmText: t("models.reset"),
      cancelText: t("common.cancel"),
      danger: true,
    });
    if (!ok) return;
    setSaving(true);
    setError("");
    try {
      await api.resetModelOptions(modelId);
      const refreshed = await api.modelOptions(modelId);
      populateFromResponse(refreshed);
      setToast(t("models.resetDone"));
      onSaved();
      setTimeout(() => setToast(""), 1600);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const hasDefaultEnv = isLlama && Boolean(defaultEnvFor(engine));

  return createPortal(
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div style={{ minWidth: 0 }}>
            <div className="row" style={{ gap: 8, marginBottom: 4 }}>
              <h3>{t("models.configTitle")}</h3>
              <span className={driverBadgeClass(effectiveDriver)}>{driverLabel(effectiveDriver)}</span>
              <span className="tag muted">{effectiveRecipe}</span>
            </div>
            <div className="mono" style={{ fontSize: 12 }}>{modelId}</div>
          </div>
          <button className="btn ghost sm icon-only" onClick={onClose} aria-label={t("common.cancel")}>
            <X size={16} />
          </button>
        </div>

        <div className="drawer-tabs">
          <button
            className={`tab${tab === "engine" ? " active" : ""}`}
            onClick={() => setTab("engine")}
          >
            {t("models.tabEngine")}
          </button>
          <button
            className={`tab${tab === "lifecycle" ? " active" : ""}`}
            onClick={() => setTab("lifecycle")}
          >
            {t("models.tabLifecycle")}
          </button>
        </div>

        <div className="drawer-body">
          {error && <div className="banner err">{error}</div>}
          {loading ? (
            <div className="hint">{t("common.loading")}</div>
          ) : tab === "engine" ? (
            <>
              <div className="section-card">
                <div className="section-card-title">
                  <span>{t("models.engineSection")}</span>
                  {selected?.backend && <span className="tag">{selected.backend}</span>}
                </div>
                <label className="field">
                  <span>{t("models.engine")}</span>
                  <select
                    value={engine}
                    onChange={(e) => handleEngineChange(e.target.value)}
                    disabled={!isLlama && compatibleEngines.length <= 1}
                  >
                    <option value="">{t("models.defaultEngine")}</option>
                    {compatibleEngines.map((e) => {
                      const d = e.driver || "llamacpp";
                      return (
                        <option key={e.id} value={e.id}>
                          {e.name} — {driverLabel(d)} · {e.backend || "?"}
                        </option>
                      );
                    })}
                  </select>
                </label>

                {selected && (
                  <div style={{ marginBottom: 12 }}>
                    <div className="mono" style={{ fontSize: 11 }}>{selected.path}</div>
                    {((selected.architectures && selected.architectures.length > 0) ||
                      (selected.tensor_types && selected.tensor_types.length > 0)) && (
                      <div className="chip-list" style={{ marginTop: 8 }}>
                        {selected.architectures?.map((a) => (
                          <span className="tag muted" key={`arch-${a}`}>{a}</span>
                        ))}
                        {selected.tensor_types?.map((tt) => (
                          <span className="tag muted mono" key={`tt-${tt}`}>{tt}</span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <label className="field" style={{ marginBottom: 0 }}>
                  <div className="field-label">
                    <span>{t("models.ctxSize")}</span>
                    {ctxSize && (
                      <button
                        type="button"
                        className="btn ghost xs"
                        onClick={() => setCtxSize("")}
                      >
                        <Eraser size={12} /> {t("common.clear")}
                      </button>
                    )}
                  </div>
                  <input
                    className="mono"
                    value={ctxSize}
                    onChange={(e) => setCtxSize(e.target.value.replace(/[^0-9]/g, ""))}
                    placeholder={
                      defaultCtxSize
                        ? t("models.ctxSizeDefaultVal", { value: defaultCtxSize })
                        : t("models.ctxSizePlaceholder")
                    }
                  />
                  <div className="hint">{t("models.ctxSizeHint")}</div>
                </label>
              </div>

              {effectiveDriver === "llamacpp" && (
                <div className="section-card">
                  <div className="section-card-title">
                    <span>{t("models.driverLlamaTitle")}</span>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setShowParams(true)}
                      disabled={!engine}
                    >
                      <Wand2 size={13} /> {t("models.insertFromCatalog")}
                    </button>
                  </div>
                  <label className="field">
                    <span>{t("models.argsText")}</span>
                    <textarea
                      value={llamacppArgs}
                      onChange={(e) => setLlamacppArgs(e.target.value)}
                      placeholder={t("models.argsPlaceholder")}
                      rows={4}
                    />
                    <div className="hint">{t("models.argsLlamaHint")}</div>
                  </label>
                  {isLlama && (
                    <label className="field" style={{ marginBottom: 0 }}>
                      <div className="field-label">
                        <span>{t("models.envText")}</span>
                        <span className="row" style={{ gap: 4 }}>
                          {hasDefaultEnv && (
                            <button
                              type="button"
                              className="btn ghost xs"
                              onClick={() => {
                                setLlamacppEnv(defaultEnvFor(engine));
                                setEnvDirty(false);
                              }}
                            >
                              <Sparkles size={12} /> {t("models.fillDefaultEnv")}
                            </button>
                          )}
                          {llamacppEnv && (
                            <button
                              type="button"
                              className="btn ghost xs"
                              onClick={() => {
                                setLlamacppEnv("");
                                setEnvDirty(true);
                              }}
                            >
                              <Eraser size={12} /> {t("common.clear")}
                            </button>
                          )}
                        </span>
                      </div>
                      <textarea
                        value={llamacppEnv}
                        onChange={(e) => {
                          setLlamacppEnv(e.target.value);
                          setEnvDirty(true);
                        }}
                        placeholder={t("models.envPlaceholder")}
                        rows={4}
                      />
                      <div className="hint">{t("models.envHint")}</div>
                    </label>
                  )}
                </div>
              )}

              {effectiveDriver === "gufo" && (
                <div className="section-card">
                  <div className="section-card-title">
                    <span>{t("models.driverGufoTitle")}</span>
                    <span className={driverBadgeClass("gufo")}>gufo</span>
                  </div>
                  <div className="form-grid">
                    <label className="field">
                      <span>{t("models.gufoThink")}</span>
                      <select value={gufoThink} onChange={(e) => setGufoThink(e.target.value)}>
                        <option value="">{t("models.gufoThinkDefault")}</option>
                        <option value="on">on</option>
                        <option value="off">off</option>
                        <option value="auto">auto</option>
                      </select>
                      <div className="hint">{t("models.gufoThinkHint")}</div>
                    </label>
                    <label className="field">
                      <span>{t("models.gufoSessions")}</span>
                      <select value={gufoSessions} onChange={(e) => setGufoSessions(e.target.value)}>
                        <option value="">{t("models.gufoSessionsDefault")}</option>
                        {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                          <option key={n} value={String(n)}>
                            {n}
                          </option>
                        ))}
                      </select>
                      <div className="hint">{t("models.gufoSessionsHint")}</div>
                    </label>
                  </div>
                  <label className="field">
                    <span>{t("models.argsTextGufo")}</span>
                    <textarea
                      value={gufoArgs}
                      onChange={(e) => setGufoArgs(e.target.value)}
                      placeholder="--reasoning-effort low --cache-disk C:\cache\gufo"
                      rows={4}
                    />
                    <div className="hint">
                      {t("models.gufoReservedHint")}
                    </div>
                  </label>
                  {isLlama && (
                    <label className="field" style={{ marginBottom: 0 }}>
                      <div className="field-label">
                        <span>{t("models.envText")}</span>
                        {llamacppEnv && (
                          <button
                            type="button"
                            className="btn ghost xs"
                            onClick={() => {
                              setLlamacppEnv("");
                              setEnvDirty(true);
                            }}
                          >
                            <Eraser size={12} /> {t("common.clear")}
                          </button>
                        )}
                      </div>
                      <textarea
                        value={llamacppEnv}
                        onChange={(e) => {
                          setLlamacppEnv(e.target.value);
                          setEnvDirty(true);
                        }}
                        placeholder={t("models.envPlaceholder")}
                        rows={3}
                      />
                      <div className="hint">{t("models.envHintGufo")}</div>
                    </label>
                  )}
                </div>
              )}

              {effectiveDriver === "halowin" && (
                <div className="section-card">
                  <div className="section-card-title">
                    <span>{t("models.driverHalowinTitle")}</span>
                    <span className={driverBadgeClass("halowin")}>halowin</span>
                  </div>
                  <div className="form-grid">
                    <label className="field">
                      <span>{t("models.parallel")}</span>
                      <select
                        value={halowinParallel}
                        onChange={(e) => setHalowinParallel(e.target.value)}
                      >
                        <option value="">{t("models.halowinDefault")}</option>
                        {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                          <option key={n} value={String(n)}>
                            {n}
                          </option>
                        ))}
                      </select>
                      <div className="hint">{t("models.parallelHint")}</div>
                    </label>
                    <label className="field">
                      <span>{t("models.reasoningEffort")}</span>
                      <select
                        value={halowinReasoningEffort}
                        onChange={(e) => setHalowinReasoningEffort(e.target.value)}
                      >
                        <option value="">{t("models.reasoningEffortEngine")}</option>
                        <option value="off">{t("models.reasoningEffortOff")}</option>
                        <option value="low">{t("models.reasoningEffortLow")}</option>
                        <option value="medium">{t("models.reasoningEffortMedium")}</option>
                        <option value="xhigh">{t("models.reasoningEffortXhigh")}</option>
                      </select>
                      <div className="hint">{t("models.reasoningEffortHint")}</div>
                    </label>
                    <label className="field">
                      <span>{t("models.halowinKvType")}</span>
                      <select
                        value={halowinKvType}
                        onChange={(e) => setHalowinKvType(e.target.value)}
                      >
                        <option value="">{t("models.halowinKvTypeDefault")}</option>
                        <option value="q8">q8</option>
                        <option value="bf16">bf16</option>
                        <option value="fp16">fp16</option>
                        <option value="nvfp4">nvfp4</option>
                      </select>
                      <div className="hint">{t("models.halowinKvTypeHint")}</div>
                    </label>
                    <label className="field">
                      <span>{t("models.halowinKvPoolTokens")}</span>
                      <input
                        className="mono"
                        value={halowinKvPoolTokens}
                        onChange={(e) => setHalowinKvPoolTokens(e.target.value.replace(/[^0-9]/g, ""))}
                        placeholder={t("models.halowinKvPoolPlaceholder")}
                      />
                      <div className="hint">{t("models.halowinKvPoolHint")}</div>
                    </label>
                    <label className="field">
                      <span>{t("models.prefillChunk")}</span>
                      <input
                        className="mono"
                        value={halowinPrefillChunk}
                        onChange={(e) => setHalowinPrefillChunk(e.target.value.replace(/[^0-9]/g, ""))}
                        placeholder="8192"
                      />
                      <div className="hint">{t("models.prefillChunkHint")}</div>
                    </label>
                    <label className="field">
                      <span>{t("models.mtpGamma")}</span>
                      <select
                        value={halowinMtpGamma}
                        onChange={(e) => setHalowinMtpGamma(e.target.value)}
                      >
                        <option value="">{t("models.mtpGammaAuto")}</option>
                        {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                          <option key={n} value={String(n)}>
                            {n}
                          </option>
                        ))}
                      </select>
                      <div className="hint">{t("models.mtpGammaHint")}</div>
                    </label>
                    <label className="field">
                      <span>{t("models.halowinMoeA4")}</span>
                      <select
                        value={halowinMoeA4}
                        onChange={(e) => setHalowinMoeA4(e.target.value)}
                      >
                        <option value="">{t("models.halowinMoeA4Default")}</option>
                        {["0", "1", "2", "3"].map((v) => (
                          <option key={v} value={v}>
                            {v}
                          </option>
                        ))}
                      </select>
                      <div className="hint">{t("models.halowinMoeA4Hint")}</div>
                    </label>
                  </div>

                  <label className="field">
                    <span>{t("models.argsTextHalowin")}</span>
                    <textarea
                      value={halowinEngineArgs}
                      onChange={(e) => setHalowinEngineArgs(e.target.value)}
                      placeholder="--flag value"
                      rows={3}
                    />
                  </label>
                  <label className="field">
                    <span>{t("models.halowinFrontArgs")}</span>
                    <textarea
                      value={halowinArgs}
                      onChange={(e) => setHalowinArgs(e.target.value)}
                      placeholder="--flag value"
                      rows={2}
                    />
                  </label>
                  {isLlama && (
                    <label className="field" style={{ marginBottom: 0 }}>
                      <span>{t("models.envText")}</span>
                      <textarea
                        value={llamacppEnv}
                        onChange={(e) => {
                          setLlamacppEnv(e.target.value);
                          setEnvDirty(true);
                        }}
                        placeholder={t("models.envPlaceholder")}
                        rows={3}
                      />
                    </label>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="section-card">
              <div className="section-card-title">{t("models.lifecycle")}</div>
              <div className="form-grid">
                <label className="field">
                  <span>{t("models.evictOnIdle")}</span>
                  <select
                    value={evictOnIdle}
                    onChange={(e) => setEvictOnIdle(e.target.value as "" | "true" | "false")}
                  >
                    <option value="">{t("models.autoEvictGlobal")}</option>
                    <option value="true">{t("models.autoEvictOn")}</option>
                    <option value="false">{t("models.autoEvictOff")}</option>
                  </select>
                  <div className="hint">{t("models.evictOnIdleHint")}</div>
                </label>
                <label className="field">
                  <span>{t("models.evictOnPressure")}</span>
                  <select
                    value={evictOnPressure}
                    onChange={(e) => setEvictOnPressure(e.target.value as "" | "true" | "false")}
                  >
                    <option value="">{t("models.autoEvictGlobal")}</option>
                    <option value="true">{t("models.autoEvictOn")}</option>
                    <option value="false">{t("models.autoEvictOff")}</option>
                  </select>
                  <div className="hint">{t("models.evictOnPressureHint")}</div>
                </label>
                <label className="field">
                  <span>{t("models.evictIdle")}</span>
                  <input
                    className="mono"
                    value={evictIdle}
                    onChange={(e) => setEvictIdle(e.target.value.replace(/[^0-9]/g, ""))}
                    placeholder={lifecycleDefaults.evict}
                  />
                </label>
                <label className="field">
                  <span>{t("models.downsizeIdle")}</span>
                  <input
                    className="mono"
                    value={downsizeIdle}
                    onChange={(e) => setDownsizeIdle(e.target.value.replace(/[^0-9]/g, ""))}
                    placeholder={lifecycleDefaults.downsize}
                  />
                </label>
              </div>
              <label className="field" style={{ marginBottom: 0 }}>
                <span>{t("models.evictWeight")}</span>
                <input
                  className="mono"
                  value={evictWeight}
                  onChange={(e) => setEvictWeight(e.target.value.replace(/[^0-9.]/g, ""))}
                  placeholder={lifecycleDefaults.weight}
                />
                <div className="hint">{t("models.lifecycleHint")}</div>
              </label>
            </div>
          )}
        </div>

        <div className="drawer-foot">
          <button className="btn ghost sm" onClick={reset} disabled={saving || loading}>
            <RotateCcw size={13} /> {t("models.reset")}
          </button>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn ghost" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button className="btn primary" onClick={save} disabled={saving || loading}>
              <Save size={14} /> {t("models.saveOptions")}
            </button>
          </div>
        </div>
      </aside>

      {showParams && engine && (
        <ParamsModal
          engineId={engine}
          engineLabel={engine}
          onClose={() => setShowParams(false)}
          onAdd={handleAddParams}
        />
      )}
      {toast && <div className="toast">{toast}</div>}
      <ConfirmHost />
    </div>,
    document.body,
  );
}
