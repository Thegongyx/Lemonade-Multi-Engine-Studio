import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import {
  RefreshCw,
  Copy,
  Save,
  Cpu,
  MemoryStick,
  HardDrive,
  Square,
  ScrollText,
  MessageSquare,
} from "lucide-react";
import { api, type SystemInfo } from "../api";
import LogsModal from "../components/LogsModal";

type LoadedEntry = { model_name?: string; backend_url?: string; status?: string; loaded?: boolean };

const fmtBytes = (n?: number | null) => {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "—";
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${n} B`;
};

type FieldType = "int" | "float" | "bool" | "text" | "select";

type Field = {
  key: string;
  group: "concurrency" | "inference" | "network" | "storage";
  type: FieldType;
  options?: string[];
  restart?: boolean;
};

const FIELDS: Field[] = [
  { key: "max_loaded_models", group: "concurrency", type: "int" },
  { key: "evict_on_idle", group: "concurrency", type: "bool" },
  { key: "evict_on_pressure", group: "concurrency", type: "bool" },
  { key: "auto_evict_threshold_pct", group: "concurrency", type: "float" },
  { key: "global_timeout", group: "inference", type: "int" },
  { key: "llamacpp.args", group: "inference", type: "text" },
  { key: "llamacpp.backend", group: "inference", type: "select", options: ["auto", "rocm", "vulkan", "cpu", "cuda"] },
  { key: "port", group: "network", type: "int", restart: true },
  { key: "host", group: "network", type: "text", restart: true },
  { key: "websocket_port", group: "network", type: "text", restart: true },
  { key: "broadcast", group: "network", type: "bool", restart: true },
  { key: "allowed_origins", group: "network", type: "text" },
  { key: "offline", group: "network", type: "bool" },
  { key: "default_model_source", group: "storage", type: "select", options: ["huggingface", "modelscope"] },
  { key: "models_dir", group: "storage", type: "text" },
  { key: "llamacpp.engines_dir", group: "storage", type: "text" },
  { key: "download_rate_limit", group: "storage", type: "text" },
  { key: "auto_check_model_updates", group: "storage", type: "bool" },
  { key: "auto_update_models", group: "storage", type: "bool" },
];

const GROUPS: Field["group"][] = ["concurrency", "inference", "network", "storage"];

type Json = Record<string, unknown>;

function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const k of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Json)[k];
  }
  return cur;
}

function setPath(target: Json, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur: Json = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]];
    if (next === null || typeof next !== "object") cur[parts[i]] = {};
    cur = cur[parts[i]] as Json;
  }
  cur[parts[parts.length - 1]] = value;
}

const toText = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

function coerce(f: Field, raw: string): unknown {
  const v = raw.trim();
  if (f.type === "bool") return v === "true";
  if (f.type === "int") return v === "" ? null : Number.parseInt(v, 10);
  if (f.type === "float") return v === "" ? null : Number.parseFloat(v);
  if (f.type === "text" && /^\d+$/.test(v)) return Number.parseInt(v, 10);
  return v;
}

export default function RuntimePage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [loaded, setLoaded] = useState<LoadedEntry[]>([]);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [logsFor, setLogsFor] = useState<string | null>(null);
  const [activeGroup, setActiveGroup] = useState<Field["group"]>("concurrency");
  const [stopping, setStopping] = useState<string | null>(null);

  const [cfg, setCfg] = useState<Json>({});
  const [defaults, setDefaults] = useState<Json>({});
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState("");

  const notify = (m: string) => {
    setToast(m);
    setTimeout(() => setToast(""), 2400);
  };

  const load = () => {
    api
      .health()
      .then((r) => {
        const v = r.all_models_loaded;
        const arr = Array.isArray(v) ? v : v ? [v] : [];
        setLoaded(arr as LoadedEntry[]);
      })
      .catch((e) => setError(String(e)));
    api.systemInfo().then(setSys).catch(() => {});
  };

  const draftFromConfig = (source: Json): Record<string, string> => {
    const next = Object.fromEntries(FIELDS.map((f) => [f.key, toText(getPath(source, f.key))]));
    for (const key of ["evict_on_idle", "evict_on_pressure"]) {
      if (next[key] === "") next[key] = toText(getPath(source, "auto_evict"));
      if (next[key] === "") next[key] = "false";
    }
    return next;
  };

  const loadConfig = () => {
    api
      .config()
      .then((r) => {
        setCfg(r);
        setDraft(draftFromConfig(r));
      })
      .catch((e) => setError(String(e)));
    api.configDefaults().then(setDefaults).catch(() => {});
  };

  useEffect(() => {
    load();
    loadConfig();
    const id = setInterval(load, 4000);
    return () => clearInterval(id);
  }, []);

  const dirty = useMemo(() => {
    const baseline = draftFromConfig(cfg);
    return FIELDS.some((f) => draft[f.key] !== baseline[f.key]);
  }, [draft, cfg]);

  const reset = () => setDraft(draftFromConfig(cfg));

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      const baseline = draftFromConfig(cfg);
      const changes: Json = {};
      for (const f of FIELDS) {
        if (draft[f.key] !== baseline[f.key]) {
          setPath(changes, f.key, coerce(f, draft[f.key] ?? ""));
        }
      }
      if (Object.keys(changes).length === 0) return;
      await api.setConfig(changes);
      notify(t("runtime.savedSettings"));
      loadConfig();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const stopModel = async (name: string) => {
    setStopping(name);
    try {
      await api.unloadModel(name);
      load();
    } catch (e) {
      setError(String(e));
    } finally {
      setStopping(null);
    }
  };

  const endpointBase = (localStorage.getItem("serverBaseUrl") || "").trim().replace(/\/$/, "") || location.origin;
  const endpoint = `${endpointBase}/v1`;
  const copy = async () => {
    await navigator.clipboard.writeText(endpoint);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const portOf = (u?: string) => {
    if (!u) return "—";
    const m = u.match(/:(\d+)/);
    return m ? m[1] : u;
  };

  const label = (f: Field) => t(`runtime.fields.${f.key.replace(/\./g, "_")}`);

  const devices = (sys?.devices ?? {}) as Record<string, any>;
  const cpu = devices.cpu as { name?: string; cores?: number; threads?: number } | undefined;
  const gpus: Array<{ name?: string; vram_gb?: number; virtual_mem_gb?: number; family?: string; integrated?: boolean }> = [
    ...(Array.isArray(devices.amd_gpu) ? devices.amd_gpu : []),
    ...(Array.isArray(devices.nvidia_gpu) ? devices.nvidia_gpu : []),
  ].filter((g) => g && g.name);
  const npu = devices.amd_npu as { name?: string; available?: boolean; family?: string; tops_max_int?: number } | undefined;
  const storage = sys?.model_storage as { used_bytes?: number; total_bytes?: number; free_bytes?: number; error?: string } | undefined;

  return (
    <>
      <div className="page-head">
        <div>
          <h2>{t("runtime.title")}</h2>
          <p>{t("runtime.desc")}</p>
        </div>
        <div className="page-head-actions">
          <button className="btn sm" onClick={load}>
            <RefreshCw size={14} /> {t("common.refresh")}
          </button>
        </div>
      </div>

      {error && <div className="banner err">{error}</div>}

      <div className="card">
        <div className="row between">
          <div>
            <div className="hint" style={{ marginTop: 0, marginBottom: 3 }}>{t("runtime.openai")}</div>
            <code className="mono" style={{ fontSize: 13, color: "var(--text)" }}>{endpoint}</code>
          </div>
          <button className="btn sm" onClick={copy}>
            <Copy size={13} /> {copied ? t("common.copied") : t("common.copy")}
          </button>
        </div>
      </div>

      <div className="card flush">
        <div className="card-head">
          <div className="row" style={{ gap: 8 }}>
            <strong>{t("runtime.running")}</strong>
            <span className={loaded.length > 0 ? "tag ok" : "tag"}>{loaded.length}</span>
          </div>
        </div>
        {loaded.length === 0 ? (
          <div className="hint" style={{ padding: 16 }}>{t("runtime.none")}</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t("models.model")}</th>
                  <th>{t("runtime.port")}</th>
                  <th>{t("common.status")}</th>
                  <th className="col-actions">{t("common.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {loaded.map((m) => {
                  const name = m.model_name || "";
                  return (
                    <tr key={name || m.backend_url}>
                      <td>
                        <div className="row nowrap" style={{ gap: 8 }}>
                          <span className="status-dot ok" />
                          <span className="cell-truncate" title={name}>
                            <strong>{name || "—"}</strong>
                          </span>
                        </div>
                      </td>
                      <td className="mono">{portOf(m.backend_url)}</td>
                      <td>
                        <span className="tag ok">{t("runtime.running")}</span>
                      </td>
                      <td className="col-actions">
                        <div className="row">
                          <button className="btn sm" onClick={() => navigate(`/chat?model=${encodeURIComponent(name)}`)}>
                            <MessageSquare size={13} /> {t("nav.chat")}
                          </button>
                          <button className="btn sm" onClick={() => setLogsFor(name)}>
                            <ScrollText size={13} /> {t("runtime.logs")}
                          </button>
                          <button
                            className="btn sm danger"
                            disabled={stopping === name}
                            onClick={() => stopModel(name)}
                          >
                            <Square size={12} /> {t("runtime.stop")}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {sys && (
        <div className="card">
          <h3>{t("runtime.hardware")}</h3>
          <div className="hw-grid">
            <div className="hw-item">
              <Cpu size={15} />
              <div>
                <div className="hw-item-label">{t("runtime.cpu")}</div>
                <div className="hw-item-value">
                  {cpu?.name || String(sys.Processor ?? "—")}
                  {cpu?.cores ? ` · ${cpu.cores}C/${cpu.threads}T` : ""}
                </div>
              </div>
            </div>
            <div className="hw-item">
              <MemoryStick size={15} />
              <div>
                <div className="hw-item-label">{t("runtime.memory")}</div>
                <div className="hw-item-value">{String(sys["Physical Memory"] || "—")}</div>
              </div>
            </div>
            {gpus.map((g, i) => (
              <div className="hw-item" key={`gpu-${i}`}>
                <Cpu size={15} />
                <div>
                  <div className="hw-item-label">
                    {t("runtime.gpu")} {i + 1}
                    {g.integrated ? ` (${t("runtime.igpu")})` : ""}
                  </div>
                  <div className="hw-item-value">
                    {g.name || "—"}
                    {g.vram_gb ? ` · ${g.vram_gb} GB` : ""}
                    {g.virtual_mem_gb ? ` (+${g.virtual_mem_gb} GB GTT)` : ""}
                    {g.family ? ` · ${g.family}` : ""}
                  </div>
                </div>
              </div>
            ))}
            {npu?.available && (
              <div className="hw-item">
                <Cpu size={15} />
                <div>
                  <div className="hw-item-label">{t("runtime.npu")}</div>
                  <div className="hw-item-value">
                    {npu.name || "—"}
                    {npu.tops_max_int ? ` · ${npu.tops_max_int} TOPS` : ""}
                    {npu.family ? ` · ${npu.family}` : ""}
                  </div>
                </div>
              </div>
            )}
            {storage && !storage.error && (
              <div className="hw-item">
                <HardDrive size={15} />
                <div>
                  <div className="hw-item-label">{t("runtime.storage")}</div>
                  <div className="hw-item-value">
                    {t("runtime.used")} {fmtBytes(storage.used_bytes)} / {fmtBytes(storage.total_bytes)}
                    {typeof storage.free_bytes === "number"
                      ? ` · ${t("runtime.free")} ${fmtBytes(storage.free_bytes)}`
                      : ""}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="card">
        <div className="row between" style={{ marginBottom: 10 }}>
          <div>
            <h3 style={{ margin: 0 }}>{t("runtime.settings")}</h3>
            <div className="hint" style={{ marginTop: 2 }}>{t("runtime.settingsHint")}</div>
          </div>
          <div className="row">
            <button className="btn sm" onClick={reset} disabled={!dirty || saving}>
              {t("common.cancel")}
            </button>
            <button className="btn sm primary" onClick={save} disabled={!dirty || saving}>
              <Save size={13} /> {t("runtime.saveSettings")}
            </button>
          </div>
        </div>

        <div className="sub-tabs" style={{ marginBottom: 12 }}>
          {GROUPS.map((g) => (
            <button
              key={g}
              className={`sub-tab${activeGroup === g ? " active" : ""}`}
              onClick={() => setActiveGroup(g)}
            >
              {t(`runtime.group_${g}`)}
            </button>
          ))}
        </div>

        <div className="cfg-group">
          {FIELDS.filter((f) => f.group === activeGroup).map((f) => {
            const def = toText(getPath(defaults, f.key));
            const value = draft[f.key] ?? "";
            return (
              <div className="cfg-row" key={f.key}>
                <div className="cfg-label">
                  <div className="row" style={{ gap: 6 }}>
                    <code className="code-inline">{f.key}</code>
                    {f.restart && <span className="tag warn">{t("runtime.restart")}</span>}
                  </div>
                  <div className="hint">{label(f)}</div>
                </div>
                <div className="cfg-input">
                  {f.type === "bool" || f.type === "select" ? (
                    <select
                      value={value}
                      onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                    >
                      {(f.type === "bool" ? ["true", "false"] : f.options ?? []).map((o) => (
                        <option key={o} value={o}>
                          {o}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      className="mono"
                      value={value}
                      placeholder={def}
                      onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                    />
                  )}
                  <div className="hint">
                    {t("runtime.default")}: {def === "" ? "—" : def}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {logsFor && <LogsModal title={logsFor} onClose={() => setLogsFor(null)} />}
      {toast && <div className="toast">{toast}</div>}
    </>
  );
}
