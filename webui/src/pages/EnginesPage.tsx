import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  RefreshCw,
  ListTree,
  DownloadCloud,
  Plus,
  Trash2,
  ChevronDown,
  ChevronRight,
  CirclePlus,
  EyeOff,
  PackageMinus,
  Wrench,
  Boxes,
  Undo2,
  X,
  Sparkles,
} from "lucide-react";
import { api, type BackendInfo, type EngineInfo } from "../api";
import ParamsModal from "../components/ParamsModal";
import EngineConfigModal from "../components/EngineConfigModal";
import { driverBadgeClass, driverLabel } from "../components/ModelConfigModal";
import DownloadProgress from "../components/DownloadProgress";
import { useToast, ToastHost } from "../components/Toast";
import { useConfirmDialog } from "../components/ConfirmDialog";

const GUFO_DEFAULT_ARCHS = ["qwen4exp", "qwen35", "qwen35moe", "deepseek4"];
const GUFO_DEFAULT_TYPES = [
  "F32", "F16", "BF16", "Q8_0", "Q6_K", "Q4_K", "Q5_K", "Q5_1", "IQ3_S", "IQ4_XS", "IQ4_NL",
];

type BackendRow = {
  recipe: string;
  backend: string;
  state: string;
  version?: string;
  release_url?: string;
  message?: string;
  can_uninstall?: boolean;
};

const isUpdatable = (state: string) => state === "update_required" || state === "update_available";

function detectDriverFromPath(rawPath: string): string | null {
  const lower = rawPath.trim().replace(/\//g, "\\").toLowerCase();
  if (lower.endsWith("\\gufo.exe") || lower === "gufo.exe" || lower.includes("\\gufo\\")) return "gufo";
  if (
    lower.endsWith("\\qwenox-win.exe") ||
    lower.endsWith("\\qwenox-engine-win.exe") ||
    lower.includes("gfx1151-engine")
  ) {
    return "halowin";
  }
  if (lower.endsWith("\\llama-server.exe") || lower === "llama-server.exe") return "llamacpp";
  return null;
}

function parseCsvList(text: string): string[] {
  return text
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function AddEngineDrawer({
  onClose,
  onAdded,
}: {
  onClose: () => void;
  onAdded: (msg: string) => void;
}) {
  const { t } = useTranslation();
  const [path, setPath] = useState("");
  const [id, setId] = useState("");
  const [driver, setDriver] = useState<"llamacpp" | "gufo" | "halowin">("llamacpp");
  const [driverTouched, setDriverTouched] = useState(false);
  const [backend, setBackend] = useState("rocm");
  const [device, setDevice] = useState("");
  const [archsText, setArchsText] = useState("");
  const [typesText, setTypesText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const onPathChange = (val: string) => {
    setPath(val);
    if (!driverTouched) {
      const detected = detectDriverFromPath(val);
      if (detected === "gufo" || detected === "halowin" || detected === "llamacpp") {
        setDriver(detected);
        if (detected === "gufo" || detected === "halowin") setBackend("rocm");
      }
    }
  };

  const submit = async () => {
    const p = path.trim();
    if (!p) {
      setError(t("engines.pathRequired"));
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const payload: Parameters<typeof api.addEngine>[0] = {
        path: p,
        driver,
        backend,
        device: device.trim(),
      };
      if (id.trim()) payload.id = id.trim();
      if (driver === "gufo") {
        const archs = parseCsvList(archsText);
        const types = parseCsvList(typesText);
        if (archs.length > 0) payload.architectures = archs;
        if (types.length > 0) payload.tensor_types = types;
      }
      const r = await api.addEngine(payload);
      onAdded(`${t("engines.added")}: ${r.id} (${r.driver || driver} · ${r.backend})`);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer sm" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div>
            <h3>{t("engines.addCustom")}</h3>
            <div className="hint" style={{ marginTop: 2 }}>{t("engines.addCustomHint")}</div>
          </div>
          <button className="btn ghost sm icon-only" onClick={onClose} aria-label={t("common.cancel")}>
            <X size={16} />
          </button>
        </div>

        <div className="drawer-body">
          {error && <div className="banner err">{error}</div>}

          <div className="section-card">
            <div className="section-card-title">{t("engines.basicSection")}</div>
            <label className="field">
              <span>{t("common.path")}</span>
              <input
                className="mono"
                value={path}
                onChange={(e) => onPathChange(e.target.value)}
                placeholder="C:\path\to\gufo.exe | llama-server.exe | build\Release"
                autoFocus
              />
              <div className="hint">{t("engines.addPathHint")}</div>
            </label>

            <div className="form-grid">
              <label className="field">
                <span>{t("engines.driver")}</span>
                <select
                  value={driver}
                  onChange={(e) => {
                    setDriverTouched(true);
                    const d = e.target.value as "llamacpp" | "gufo" | "halowin";
                    setDriver(d);
                    if (d === "gufo" || d === "halowin") setBackend("rocm");
                  }}
                >
                  <option value="llamacpp">llama.cpp</option>
                  <option value="gufo">gufo</option>
                  <option value="halowin">halowin</option>
                </select>
              </label>
              <label className="field">
                <span>{t("engines.customId")}</span>
                <input
                  className="mono"
                  value={id}
                  onChange={(e) => setId(e.target.value)}
                  placeholder={t("engines.customIdPlaceholder")}
                />
              </label>
              <label className="field" style={{ marginBottom: 0 }}>
                <span>{t("common.backend")}</span>
                <select value={backend} onChange={(e) => setBackend(e.target.value)}>
                  {["rocm", "vulkan", "cpu", "cuda", "metal", "auto"].map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" style={{ marginBottom: 0 }}>
                <span>{t("common.device")}</span>
                <input
                  className="mono"
                  value={device}
                  onChange={(e) => setDevice(e.target.value)}
                  placeholder={driver === "llamacpp" ? "ROCm0 / Vulkan0" : t("common.optional")}
                />
              </label>
            </div>
          </div>

          {driver === "gufo" && (
            <div className="section-card">
              <div className="section-card-title">
                <span>{t("engines.capabilities")}</span>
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
              </div>
              <label className="field">
                <span>{t("engines.architectures")}</span>
                <input
                  className="mono"
                  value={archsText}
                  onChange={(e) => setArchsText(e.target.value)}
                  placeholder="qwen4exp, qwen35, qwen35moe, deepseek4"
                />
              </label>
              <label className="field" style={{ marginBottom: 0 }}>
                <span>{t("engines.tensorTypes")}</span>
                <textarea
                  value={typesText}
                  onChange={(e) => setTypesText(e.target.value)}
                  placeholder="F32, F16, BF16, Q8_0, Q6_K, Q4_K, Q5_K, Q5_1, IQ3_S, IQ4_XS, IQ4_NL"
                  rows={2}
                />
                <div className="hint">{t("engines.capabilitiesHint")}</div>
              </label>
            </div>
          )}
        </div>

        <div className="drawer-foot">
          <span className="hint" />
          <div className="row">
            <button className="btn ghost" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button className="btn primary" onClick={submit} disabled={submitting || !path.trim()}>
              <Plus size={14} /> {t("engines.addCustom")}
            </button>
          </div>
        </div>
      </aside>
    </div>,
    document.body,
  );
}

export default function EnginesPage() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"list" | "download">("list");
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [backends, setBackends] = useState<BackendRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [paramsFor, setParamsFor] = useState<EngineInfo | null>(null);
  const [configFor, setConfigFor] = useState<EngineInfo | null>(null);
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());

  const { toasts, removeToast, showError, showSuccess } = useToast();
  const { confirm, ConfirmHost } = useConfirmDialog();

  const grouped = useMemo(() => {
    const m = new Map<string, BackendRow[]>();
    backends
      .filter((b) => b.state !== "unsupported")
      .forEach((b) => {
        if (!m.has(b.recipe)) m.set(b.recipe, []);
        m.get(b.recipe)!.push(b);
      });
    return Array.from(m.entries());
  }, [backends]);

  const toggleGroup = (r: string) =>
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(r)) next.delete(r);
      else next.add(r);
      return next;
    });

  const load = () => {
    setLoading(true);
    setError("");
    api
      .listEngines()
      .then((r) => setEngines(r.engines || []))
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
    api
      .systemInfo()
      .then((r) => {
        const rows: BackendRow[] = [];
        const recs = r.recipes || {};
        Object.entries(recs).forEach(([recipe, v]) => {
          const backs = v.backends || {};
          Object.entries(backs).forEach(([backend, bv]) => {
            const info = bv as BackendInfo;
            rows.push({
              recipe,
              backend,
              state: info?.state || "",
              version: info?.version,
              release_url: info?.release_url,
              message: info?.message,
              can_uninstall: info?.can_uninstall,
            });
          });
        });
        rows.sort((a, b) => (a.recipe + a.backend).localeCompare(b.recipe + b.backend));
        setBackends(rows);
      })
      .catch(() => {});
  };
  useEffect(load, []);

  const registerEngine = async (engine: EngineInfo) => {
    try {
      const r = await api.addEngine({ path: engine.path, driver: engine.driver });
      showSuccess(`${t("engines.added")}: ${r.id} (${r.backend})`);
      load();
    } catch (e) {
      showError(String(e));
    }
  };

  const hideEngine = async (engine: EngineInfo) => {
    const ok = await confirm({
      title: t("engines.hideTitle"),
      message: t("engines.confirmHide", { name: engine.name }),
      confirmText: t("engines.hide"),
      cancelText: t("common.cancel"),
    });
    if (!ok) return;
    try {
      await api.deleteEngine(engine.id, "unregister");
      showSuccess(`${t("engines.hidden")}: ${engine.id}`);
      load();
    } catch (e) {
      showError(String(e));
    }
  };

  const removeEngine = async (engine: EngineInfo) => {
    const ok = await confirm({
      title: t("engines.unregisterTitle"),
      message: t("engines.confirmUnregister", { name: engine.name }),
      confirmText: t("engines.unregister"),
      cancelText: t("common.cancel"),
    });
    if (!ok) return;
    try {
      await api.deleteEngine(engine.id, "unregister");
      showSuccess(`${t("engines.removed")}: ${engine.id}`);
      load();
    } catch (e) {
      showError(String(e));
    }
  };

  const deleteEngineFiles = async (engine: EngineInfo) => {
    const ok = await confirm({
      title: t("engines.deleteFilesTitle"),
      message: t("engines.confirmDeleteFiles", { name: engine.name, path: engine.path }),
      confirmText: t("engines.deleteFiles"),
      cancelText: t("common.cancel"),
      danger: true,
      requireText: engine.id,
    });
    if (!ok) return;
    try {
      await api.deleteEngine(engine.id, "delete");
      showSuccess(`${t("engines.deleted")}: ${engine.id}`);
      load();
    } catch (e) {
      showError(String(e));
    }
  };

  const uninstallEngine = async (engine: EngineInfo) => {
    const ok = await confirm({
      title: t("engines.uninstallTitle"),
      message: t("engines.confirmUninstall", { name: engine.name }),
      confirmText: t("common.delete"),
      cancelText: t("common.cancel"),
      danger: true,
    });
    if (!ok) return;
    const recipe = engine.recipe || "llamacpp";
    const backend = engine.backend_ref || engine.id;
    try {
      await api.uninstallBackend(recipe, backend);
      showSuccess(`${t("engines.removed")}: ${engine.id}`);
      load();
    } catch (e) {
      showError(String(e));
    }
  };

  const updateEngine = async (engine: EngineInfo) => {
    const recipe = engine.recipe || "llamacpp";
    const backend = engine.backend_ref || engine.id;
    const key = `update:${engine.id}`;
    setBusy(key);
    try {
      await api.installBackend(recipe, backend);
      showSuccess(`${t("engines.installing")}: ${recipe}:${backend}`);
      load();
    } catch (e) {
      showError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const install = async (recipe: string, backend: string) => {
    const key = `${recipe}:${backend}`;
    setBusy(key);
    setError("");
    try {
      await api.installBackend(recipe, backend);
      showSuccess(`${t("engines.installing")}: ${key}`);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const updateAll = async () => {
    const targets = grouped.flatMap(([, rows]) => rows.filter((r) => isUpdatable(r.state)));
    if (targets.length === 0) return;
    const ok = await confirm({
      title: t("engines.updateAllTitle"),
      message: t("engines.confirmUpdateAll", { count: targets.length }),
      confirmText: t("engines.updateAll"),
      cancelText: t("common.cancel"),
    });
    if (!ok) return;
    for (const row of targets) {
      setBusy(`${row.recipe}:${row.backend}`);
      try {
        await api.installBackend(row.recipe, row.backend);
      } catch (e) {
        showError(`${row.recipe}:${row.backend} — ${String(e)}`);
      }
    }
    setBusy(null);
    showSuccess(t("engines.updated"));
    load();
  };

  const updatableCount = grouped.reduce(
    (sum, [, rows]) => sum + rows.filter((r) => isUpdatable(r.state)).length,
    0,
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h2>{t("engines.title")}</h2>
          <p>{t("engines.desc")}</p>
        </div>
        <div className="page-head-actions">
          <button className="btn sm" onClick={load} disabled={loading}>
            <RefreshCw size={14} /> {t("common.refresh")}
          </button>
          <button className="btn sm primary" onClick={() => setShowAdd(true)}>
            <Plus size={14} /> {t("engines.addCustom")}
          </button>
        </div>
      </div>

      <div className="tabs">
        <button className={`tab${tab === "list" ? " active" : ""}`} onClick={() => setTab("list")}>
          {t("engines.tabList")}
        </button>
        <button className={`tab${tab === "download" ? " active" : ""}`} onClick={() => setTab("download")}>
          {t("engines.tabDownload")}
          {updatableCount > 0 && <span className="tag warn" style={{ padding: "0 6px" }}>{updatableCount}</span>}
        </button>
      </div>

      {tab === "list" && (
        <>
          <div className="stat-tiles">
            <div className="stat-tile">
              <span className="ico"><Boxes size={17} /></span>
              <div>
                <div className="v">{engines.length}</div>
                <div className="k">{t("engines.statTotal")}</div>
              </div>
            </div>
            <div className="stat-tile">
              <span className="ico"><CirclePlus size={17} /></span>
              <div>
                <div className="v">{engines.filter((e) => e.source === "registered").length}</div>
                <div className="k">{t("engines.statRegistered")}</div>
              </div>
            </div>
            <div className="stat-tile">
              <span className="ico"><DownloadCloud size={17} /></span>
              <div>
                <div className="v">{engines.filter((e) => e.update_available).length}</div>
                <div className="k">{t("engines.statUpdatable")}</div>
              </div>
            </div>
          </div>

          {error && <div className="banner err">{error}</div>}

          <div className="card flush">
            <div className="card-head">
              <strong>{t("engines.registered")}</strong>
              <span className="hint" style={{ marginTop: 0 }}>
                {engines.length} {t("engines.statTotal")}
              </span>
            </div>
            {loading && <div className="hint" style={{ padding: 16 }}>{t("common.loading")}</div>}
            {!loading && engines.length === 0 && (
              <div className="hint" style={{ padding: 16 }}>{t("engines.noEngines")}</div>
            )}
            {engines.length > 0 && (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>{t("common.name")}</th>
                      <th>{t("engines.driver")}</th>
                      <th>{t("common.backend")}</th>
                      <th>{t("common.device")}</th>
                      <th>{t("common.path")}</th>
                      <th className="col-actions">{t("common.actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {engines.map((e) => {
                      const d = e.driver || "llamacpp";
                      const isLlamaDriver = d === "llamacpp";
                      return (
                        <tr key={e.id}>
                          <td>
                            <div className="row nowrap" style={{ gap: 7 }}>
                              <span className={`status-dot ${e.exists === false ? "err" : "ok"}`} />
                              <span className="cell-truncate narrow" title={e.name}>
                                <strong>{e.name}</strong>
                              </span>
                            </div>
                            <div className="model-meta">
                              <span className="tag muted">{e.source}</span>
                              {e.update_available && <span className="tag warn">{t("engines.stateUpdate")}</span>}
                              {e.exists === false && <span className="tag err">{t("engines.missing")}</span>}
                            </div>
                          </td>
                          <td>
                            <span className={driverBadgeClass(d)}>{driverLabel(d)}</span>
                          </td>
                          <td>
                            <span className="tag">{e.backend || "—"}</span>
                          </td>
                          <td className="mono">{e.device || "—"}</td>
                          <td className="mono">
                            <span className="cell-truncate" title={e.path}>
                              {e.path}
                            </span>
                          </td>
                          <td className="col-actions">
                            <div className="row">
                              <button className="btn sm" onClick={() => setConfigFor(e)}>
                                <Wrench size={13} /> {t("engines.configBtn")}
                              </button>
                              {isLlamaDriver && (
                                <button className="btn sm" onClick={() => setParamsFor(e)} title={t("engines.params")}>
                                  <ListTree size={13} /> {t("models.params")}
                                </button>
                              )}
                              {e.update_available && (
                                <button
                                  className="btn sm primary"
                                  disabled={busy === `update:${e.id}`}
                                  onClick={() => updateEngine(e)}
                                >
                                  <DownloadCloud size={13} /> {t("engines.update")}
                                </button>
                              )}
                              {e.source === "discovered" && (
                                <button
                                  className="btn sm icon-only"
                                  onClick={() => registerEngine(e)}
                                  title={t("engines.register")}
                                >
                                  <CirclePlus size={14} />
                                </button>
                              )}
                              {e.can_hide && (
                                <button
                                  className="btn sm icon-only"
                                  onClick={() => hideEngine(e)}
                                  title={t("engines.hide")}
                                >
                                  <EyeOff size={14} />
                                </button>
                              )}
                              {e.can_uninstall && (
                                <button
                                  className="btn sm icon-only"
                                  onClick={() => uninstallEngine(e)}
                                  title={t("common.delete")}
                                >
                                  <PackageMinus size={14} />
                                </button>
                              )}
                              {e.can_delete_files && !e.can_uninstall && (
                                <button
                                  className="btn sm icon-only"
                                  onClick={() => deleteEngineFiles(e)}
                                  title={t("engines.deleteFiles")}
                                >
                                  <Trash2 size={14} />
                                </button>
                              )}
                              {e.source === "registered" && (
                                <button
                                  className="btn sm icon-only"
                                  onClick={() => removeEngine(e)}
                                  title={t("engines.unregister")}
                                >
                                  <Undo2 size={14} />
                                </button>
                              )}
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
        </>
      )}

      {tab === "download" && <DownloadProgress type="backend" onFinished={load} />}

      {tab === "download" && (
        <div className="card">
          <div className="row between" style={{ marginBottom: 10 }}>
            <h3 style={{ margin: 0 }}>{t("engines.download")}</h3>
            <div className="row">
              {updatableCount > 0 && (
                <button className="btn sm primary" onClick={updateAll} disabled={busy !== null}>
                  <DownloadCloud size={14} /> {t("engines.updateAll")} ({updatableCount})
                </button>
              )}
              <button className="btn sm" onClick={load} disabled={loading}>
                <RefreshCw size={14} /> {t("common.refresh")}
              </button>
            </div>
          </div>
          <div className="hint" style={{ marginBottom: 10 }}>{t("engines.downloadHint")}</div>
          {grouped.map(([recipe, rows]) => {
            const open = openGroups.has(recipe);
            const installed = rows.filter((r) => r.state === "installed").length;
            const updatable = rows.filter((r) => isUpdatable(r.state)).length;
            return (
              <div className="group" key={recipe}>
                <div className="group-head" onClick={() => toggleGroup(recipe)}>
                  {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                  <strong>{recipe}</strong>
                  <span className="tag">
                    {installed}/{rows.length}
                  </span>
                  {updatable > 0 && (
                    <span className="tag warn">
                      {updatable} {t("engines.updatesAvailable")}
                    </span>
                  )}
                </div>
                {open && (
                  <table>
                    <thead>
                      <tr>
                        <th>{t("common.name")}</th>
                        <th>{t("common.status")}</th>
                        <th>{t("engines.version")}</th>
                        <th className="col-actions" />
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((b) => {
                        const key = `${b.recipe}:${b.backend}`;
                        const installedLike = b.state === "installed" || isUpdatable(b.state);
                        return (
                          <tr key={key}>
                            <td>
                              <strong>{b.backend}</strong>
                              {b.message && (
                                <div className="mono cell-truncate" title={b.message}>
                                  {b.message}
                                </div>
                              )}
                            </td>
                            <td>
                              {b.state === "installed" ? (
                                <span className="tag ok">{t("engines.stateInstalled")}</span>
                              ) : isUpdatable(b.state) ? (
                                <span className="tag warn">{t("engines.stateUpdate")}</span>
                              ) : (
                                <span className="tag">{b.state || t("engines.stateInstallable")}</span>
                              )}
                            </td>
                            <td className="mono">
                              {b.release_url ? (
                                <a href={b.release_url} target="_blank" rel="noreferrer">
                                  {b.version || "—"}
                                </a>
                              ) : (
                                b.version || "—"
                              )}
                            </td>
                            <td className="col-actions">
                              <div className="row">
                                <button
                                  className={`btn sm${isUpdatable(b.state) ? " primary" : ""}`}
                                  disabled={busy === key}
                                  onClick={() => install(b.recipe, b.backend)}
                                >
                                  <DownloadCloud size={13} />{" "}
                                  {isUpdatable(b.state)
                                    ? t("engines.update")
                                    : b.state === "installed"
                                      ? t("engines.reinstall")
                                      : t("engines.download")}
                                </button>
                                {installedLike && (
                                  <button
                                    className="btn sm icon-only"
                                    disabled={busy === key}
                                    onClick={() =>
                                      uninstallEngine({
                                        id: b.backend,
                                        name: b.backend,
                                        path: "",
                                        backend: b.backend,
                                        recipe: b.recipe,
                                        backend_ref: b.backend,
                                        source: "downloaded",
                                        exists: true,
                                      })
                                    }
                                    title={t("common.delete")}
                                  >
                                    <Trash2 size={14} />
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })}
        </div>
      )}

      {showAdd && (
        <AddEngineDrawer
          onClose={() => setShowAdd(false)}
          onAdded={(msg) => {
            showSuccess(msg);
            load();
          }}
        />
      )}
      {paramsFor && (
        <ParamsModal
          engineId={paramsFor.id}
          engineLabel={`${paramsFor.name} — ${paramsFor.path}`}
          onClose={() => setParamsFor(null)}
          onAdd={(params) => showSuccess(`${params.length} ${t("params.selected")}`)}
        />
      )}
      {configFor && (
        <EngineConfigModal
          engine={configFor}
          onClose={() => setConfigFor(null)}
          onSaved={load}
        />
      )}
      <ToastHost toasts={toasts} onRemove={removeToast} />
      <ConfirmHost />
    </>
  );
}
