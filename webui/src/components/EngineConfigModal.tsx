import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { X, Save, Wrench, Sparkles } from "lucide-react";
import { api, type EngineInfo } from "../api";
import { driverBadgeClass, driverLabel } from "./ModelConfigModal";

const GUFO_DEFAULT_ARCHS = ["qwen4exp", "qwen35", "qwen35moe", "deepseek4"];
const GUFO_DEFAULT_TYPES = [
  "F32", "F16", "BF16", "Q8_0", "Q6_K", "Q4_K", "Q5_K", "Q5_1", "IQ3_S", "IQ4_XS", "IQ4_NL",
];

function envToText(env?: Record<string, string>): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n|;/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

function parseCsvList(text: string): string[] {
  return text
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export default function EngineConfigModal({
  engine,
  onClose,
  onSaved,
}: {
  engine: EngineInfo;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const editable = engine.source === "registered";
  const [path, setPath] = useState(engine.path || "");
  const [driver, setDriver] = useState(engine.driver || "llamacpp");
  const [backend, setBackend] = useState(engine.backend || "cpu");
  const [device, setDevice] = useState(engine.device || "");
  const [envText, setEnvText] = useState(envToText(engine.env));
  const [archsText, setArchsText] = useState((engine.architectures || []).join(", "));
  const [typesText, setTypesText] = useState((engine.tensor_types || []).join(", "));
  const [version, setVersion] = useState("");
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const probe = async () => {
    setProbing(true);
    setError("");
    try {
      const r = await api.engineVersion(engine.id);
      setVersion(r.version || "—");
    } catch (e) {
      setError(String(e));
    } finally {
      setProbing(false);
    }
  };

  const save = async () => {
    if (!path.trim()) {
      setError(t("engines.pathRequired"));
      return;
    }
    setSaving(true);
    setError("");
    try {
      const archs = parseCsvList(archsText);
      const types = parseCsvList(typesText);
      const env = parseEnv(envText);
      await api.updateEngine(engine.id, {
        path: path.trim(),
        driver,
        backend,
        device: device.trim(),
        env: Object.keys(env).length > 0 ? env : null,
        architectures: driver === "gufo" || archs.length > 0 ? (archs.length > 0 ? archs : null) : null,
        tensor_types: driver === "gufo" || types.length > 0 ? (types.length > 0 ? types : null) : null,
      });
      setToast(t("engines.saved"));
      onSaved();
      setTimeout(() => setToast(""), 1500);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer sm" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div style={{ minWidth: 0 }}>
            <div className="row" style={{ gap: 8, marginBottom: 4 }}>
              <h3>{t("engines.configTitle")}</h3>
              <span className={driverBadgeClass(driver)}>{driverLabel(driver)}</span>
            </div>
            <div className="mono">{engine.id}</div>
          </div>
          <button className="btn ghost sm icon-only" onClick={onClose} aria-label={t("common.cancel")}>
            <X size={16} />
          </button>
        </div>

        <div className="drawer-body">
          {error && <div className="banner err">{error}</div>}
          {!editable && <div className="banner warn">{t("engines.notEditable")}</div>}

          <div className="section-card">
            <div className="section-card-title">{t("engines.basicSection")}</div>
            <label className="field">
              <span>{t("common.path")}</span>
              <input
                className="mono"
                value={path}
                onChange={(e) => setPath(e.target.value)}
                disabled={!editable}
              />
            </label>
            <div className="form-grid-3">
              <label className="field">
                <span>{t("engines.driver")}</span>
                <select value={driver} onChange={(e) => setDriver(e.target.value)} disabled={!editable}>
                  <option value="llamacpp">llama.cpp</option>
                  <option value="gufo">gufo</option>
                  <option value="halowin">halowin</option>
                </select>
              </label>
              <label className="field">
                <span>{t("common.backend")}</span>
                <select value={backend} onChange={(e) => setBackend(e.target.value)} disabled={!editable}>
                  {["rocm", "vulkan", "cpu", "cuda", "metal", "auto"].map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>{t("common.device")}</span>
                <input
                  className="mono"
                  value={device}
                  onChange={(e) => setDevice(e.target.value)}
                  placeholder="ROCm0 / Vulkan0"
                  disabled={!editable}
                />
              </label>
            </div>
            <div className="row" style={{ marginTop: 4 }}>
              <button className="btn sm" onClick={probe} disabled={probing}>
                <Wrench size={13} /> {t("engines.probeVersion")}
              </button>
              {version && (
                <span className="tag ok mono">
                  {t("engines.version")}: {version}
                </span>
              )}
            </div>
          </div>

          {driver === "gufo" && (
            <div className="section-card">
              <div className="section-card-title">
                <span>{t("engines.capabilities")}</span>
                {editable && (
                  <button
                    type="button"
                    className="btn ghost xs"
                    onClick={() => {
                      setArchsText(GUFO_DEFAULT_ARCHS.join(", "));
                      setTypesText(GUFO_DEFAULT_TYPES.join(", "));
                    }}
                  >
                    <Sparkles size={12} /> {t("engines.fillGufoPreset")}
                  </button>
                )}
              </div>
              <label className="field">
                <span>{t("engines.architectures")}</span>
                <input
                  className="mono"
                  value={archsText}
                  onChange={(e) => setArchsText(e.target.value)}
                  placeholder="qwen4exp, qwen35, qwen35moe, deepseek4"
                  disabled={!editable}
                />
              </label>
              <label className="field" style={{ marginBottom: 0 }}>
                <span>{t("engines.tensorTypes")}</span>
                <textarea
                  value={typesText}
                  onChange={(e) => setTypesText(e.target.value)}
                  placeholder="F32, F16, BF16, Q8_0, Q6_K, Q4_K, Q5_K, Q5_1, IQ3_S, IQ4_XS, IQ4_NL"
                  rows={2}
                  disabled={!editable}
                />
                <div className="hint">{t("engines.capabilitiesHint")}</div>
              </label>
            </div>
          )}

          <div className="section-card">
            <div className="section-card-title">{t("engines.envText")}</div>
            <label className="field" style={{ marginBottom: 0 }}>
              <textarea
                className="mono"
                value={envText}
                onChange={(e) => setEnvText(e.target.value)}
                placeholder={"KEY=VALUE\nLLAMA_MMB=1"}
                rows={4}
                disabled={!editable}
              />
              <div className="hint">{t("engines.envHint")}</div>
            </label>
          </div>
        </div>

        <div className="drawer-foot">
          <span className="hint" />
          <div className="row">
            <button className="btn ghost" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button className="btn primary" onClick={save} disabled={!editable || saving}>
              <Save size={14} /> {t("common.save")}
            </button>
          </div>
        </div>
      </aside>
      {toast && <div className="toast">{toast}</div>}
    </div>,
    document.body,
  );
}
