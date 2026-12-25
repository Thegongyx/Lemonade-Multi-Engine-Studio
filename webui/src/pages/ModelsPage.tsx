import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FolderPlus,
  FolderOpen,
  Save,
  Trash2,
  Play,
  Square,
  ScrollText,
  SlidersHorizontal,
  RefreshCw,
  Search,
  DownloadCloud,
  CloudDownload,
  FileText,
} from "lucide-react";
import { api, type EngineInfo, type ModelInfo } from "../api";
import ModelConfigModal, { driverBadgeClass, driverLabel } from "../components/ModelConfigModal";
import ModelDownload from "../components/ModelDownload";
import ModelFilesModal from "../components/ModelFilesModal";
import LogsModal from "../components/LogsModal";
import { useToast, ToastHost } from "../components/Toast";
import { useConfirmDialog } from "../components/ConfirmDialog";

const CAP_LABELS = new Set(["vision", "mtp", "dflash", "dspark", "thinking", "reasoning", "coding"]);

export default function ModelsPage() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"list" | "download">("list");
  const [pathsOpen, setPathsOpen] = useState(false);
  const [paths, setPaths] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [loaded, setLoaded] = useState<Set<string>>(new Set());
  const [configFor, setConfigFor] = useState<string | null>(null);
  const [logsFor, setLogsFor] = useState<string | null>(null);
  const [filesFor, setFilesFor] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<"status" | "name" | "size">("status");
  const [filterMode, setFilterMode] = useState<"all" | "running" | "updatable">("all");
  const [driverFilter, setDriverFilter] = useState<"all" | "llamacpp" | "gufo" | "halowin">("all");
  const [checking, setChecking] = useState(false);

  const { toasts, removeToast, showError, showSuccess, showWarning } = useToast();
  const { confirm, ConfirmHost } = useConfirmDialog();

  const engineById = useMemo(() => {
    const map = new Map<string, EngineInfo>();
    for (const e of engines) map.set(e.id, e);
    return map;
  }, [engines]);

  const loadedSet = (h: { all_models_loaded?: unknown }): Set<string> => {
    const v = h.all_models_loaded;
    const arr = Array.isArray(v) ? v : v ? [v] : [];
    const names = arr
      .map((x) => (x as { model_name?: string })?.model_name)
      .filter((n): n is string => Boolean(n));
    return new Set(names);
  };

  const loadModels = () => {
    api
      .listModels()
      .then((r) => setModels(r.data || []))
      .catch((e) => setError(String(e)));
    api
      .health()
      .then((r) => setLoaded(loadedSet(r)))
      .catch(() => {});
  };

  const loadAll = () => {
    api.modelPaths().then((r) => setPaths(r.paths || [])).catch(() => {});
    api.listEngines().then((r) => setEngines(r.engines || [])).catch(() => {});
    loadModels();
  };

  useEffect(loadAll, []);
  useEffect(() => {
    const id = setInterval(() => {
      api
        .health()
        .then((r) => setLoaded(loadedSet(r)))
        .catch(() => {});
    }, 4000);
    return () => clearInterval(id);
  }, []);

  const addPath = () => {
    const v = draft.trim();
    if (!v || paths.includes(v)) return;
    setPaths((p) => [...p, v]);
    setDraft("");
  };

  const savePaths = async () => {
    try {
      const r = await api.setModelPaths(paths);
      setPaths(r.paths || paths);
      showSuccess(t("paths.saved"));
      loadModels();
    } catch (e) {
      setError(String(e));
    }
  };

  const start = async (id: string) => {
    setBusy(id);
    setError("");
    try {
      await api.loadModel(id);
      showSuccess(t("runtime.starting"));
      loadModels();
    } catch (e) {
      setError(String(e));
      setLogsFor(id);
    } finally {
      setBusy(null);
    }
  };

  const stop = async (id: string) => {
    setBusy(id);
    setError("");
    try {
      await api.unloadModel(id);
      loadModels();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const removeModel = async (m: ModelInfo) => {
    const ok = await confirm({
      title: t("models.deleteTitle"),
      message: t("models.confirmDelete", { name: m.id }),
      confirmText: t("common.delete"),
      cancelText: t("common.cancel"),
      danger: true,
    });
    if (!ok) return;
    setBusy(m.id);
    try {
      await api.deleteModel(m.id);
      showSuccess(`${t("models.deleted")}: ${m.id}`);
      loadModels();
    } catch (e) {
      showError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const updateModel = async (m: ModelInfo) => {
    const ok = await confirm({
      title: t("models.updateTitle"),
      message: t("models.confirmUpdate", { name: m.id }),
      confirmText: t("engines.update"),
      cancelText: t("common.cancel"),
    });
    if (!ok) return;
    setBusy(m.id);
    try {
      await api.pull({ model: m.id, do_not_upgrade: false });
      showSuccess(`${t("models.updating")}: ${m.id}`);
      loadModels();
    } catch (e) {
      showError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const checkUpdates = async () => {
    setChecking(true);
    try {
      const r = await api.checkModelUpdates();
      if (r.updates_available > 0) {
        showWarning(t("models.updatesFound", { count: r.updates_available }));
      } else {
        showSuccess(t("models.upToDate"));
      }
      loadModels();
    } catch (e) {
      showError(String(e));
    } finally {
      setChecking(false);
    }
  };

  const resolveEngineInfo = (m: ModelInfo): { name: string; driver: string } => {
    if (m.recipe === "halowin") return { name: "halowin", driver: "halowin" };
    const id = String((m.recipe_options?.llamacpp_engine as string) || "");
    if (id) {
      const info = engineById.get(id);
      return { name: info?.name || id, driver: info?.driver || "llamacpp" };
    }
    return { name: t("models.defaultEngine"), driver: "llamacpp" };
  };

  const runningCount = useMemo(
    () => models.filter((m) => loaded.has(m.id)).length,
    [models, loaded],
  );
  const updateCount = useMemo(
    () => models.filter((m) => m.update_available).length,
    [models],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = models;
    if (filterMode === "updatable") list = list.filter((m) => m.update_available);
    if (filterMode === "running") list = list.filter((m) => loaded.has(m.id));
    if (driverFilter !== "all") {
      list = list.filter((m) => resolveEngineInfo(m).driver === driverFilter);
    }
    if (q) {
      list = list.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          resolveEngineInfo(m).name.toLowerCase().includes(q),
      );
    }
    const sorted = [...list];
    if (sortBy === "name") {
      sorted.sort((a, b) => a.id.localeCompare(b.id));
    } else if (sortBy === "size") {
      sorted.sort((a, b) => (b.size || 0) - (a.size || 0) || a.id.localeCompare(b.id));
    } else {
      sorted.sort(
        (a, b) => Number(loaded.has(b.id)) - Number(loaded.has(a.id)) || a.id.localeCompare(b.id),
      );
    }
    return sorted;
  }, [models, query, filterMode, driverFilter, sortBy, loaded, engineById]);

  return (
    <>
      <div className="page-head">
        <div>
          <h2>{t("models.title")}</h2>
          <p>{t("models.desc")}</p>
        </div>
        <div className="page-head-actions">
          <button
            className={`btn sm${pathsOpen ? " primary" : ""}`}
            onClick={() => setPathsOpen((v) => !v)}
          >
            <FolderOpen size={14} /> {t("paths.toggleBtn")} ({paths.length})
          </button>
          <button className="btn sm" onClick={checkUpdates} disabled={checking}>
            <CloudDownload size={14} /> {t("models.checkUpdates")}
          </button>
          <button className="btn sm" onClick={loadAll}>
            <RefreshCw size={14} /> {t("common.refresh")}
          </button>
        </div>
      </div>

      {pathsOpen && (
        <div className="sub-panel">
          <div className="row between" style={{ marginBottom: 8 }}>
            <strong style={{ fontSize: 13 }}>{t("paths.title")}</strong>
            <span className="hint" style={{ marginTop: 0 }}>{t("paths.hint")}</span>
          </div>
          <div className="row nowrap">
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addPath()}
              placeholder="D:\models  |  C:\Users\me\.cache\huggingface\hub"
              className="mono"
            />
            <button className="btn sm" onClick={addPath} disabled={!draft.trim()}>
              <FolderPlus size={14} /> {t("paths.add")}
            </button>
            <button className="btn sm primary" onClick={savePaths}>
              <Save size={14} /> {t("paths.saveScan")}
            </button>
          </div>
          {paths.length > 0 && (
            <div className="chip-list" style={{ marginTop: 10 }}>
              {paths.map((p, i) => (
                <span className="chip" key={p}>
                  <span className="mono">{p}</span>
                  <button onClick={() => setPaths((prev) => prev.filter((_, j) => j !== i))}>
                    <Trash2 size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="tabs">
        <button className={`tab${tab === "list" ? " active" : ""}`} onClick={() => setTab("list")}>
          {t("models.tabList")}
        </button>
        <button className={`tab${tab === "download" ? " active" : ""}`} onClick={() => setTab("download")}>
          {t("models.tabDownload")}
        </button>
      </div>

      {tab === "list" && (
        <div className="card flush">
          <div className="card-head">
            <div className="row" style={{ gap: 8 }}>
              <div className="filter-pills">
                <button
                  className={`filter-pill${filterMode === "all" ? " active" : ""}`}
                  onClick={() => setFilterMode("all")}
                >
                  {t("models.filterAll")} <span className="cnt">{models.length}</span>
                </button>
                <button
                  className={`filter-pill${filterMode === "running" ? " active" : ""}`}
                  onClick={() => setFilterMode("running")}
                >
                  <span className={`status-dot ${runningCount > 0 ? "ok" : ""}`} />
                  {t("models.filterRunning")} <span className="cnt">{runningCount}</span>
                </button>
                <button
                  className={`filter-pill${filterMode === "updatable" ? " active" : ""}`}
                  onClick={() => setFilterMode("updatable")}
                >
                  {t("models.filterUpdatable")} <span className="cnt">{updateCount}</span>
                </button>
              </div>
              <select
                value={driverFilter}
                onChange={(e) => setDriverFilter(e.target.value as typeof driverFilter)}
                style={{ width: 126, height: 30, padding: "0 24px 0 9px", fontSize: 12 }}
              >
                <option value="all">{t("models.allDrivers")}</option>
                <option value="llamacpp">llama.cpp</option>
                <option value="gufo">gufo</option>
                <option value="halowin">halowin</option>
              </select>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
                style={{ width: 112, height: 30, padding: "0 24px 0 9px", fontSize: 12 }}
              >
                <option value="status">{t("models.sortStatus")}</option>
                <option value="name">{t("models.sortName")}</option>
                <option value="size">{t("models.sortSize")}</option>
              </select>
              <div className="search-box">
                <Search size={13} />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("common.search")}
                />
              </div>
            </div>
          </div>

          {error && <div className="banner err" style={{ margin: 12 }}>{error}</div>}
          {models.length === 0 && (
            <div className="hint" style={{ padding: 20 }}>{t("models.noModels")}</div>
          )}
          {models.length > 0 && filtered.length === 0 && (
            <div className="hint" style={{ padding: 20 }}>{t("common.empty")}</div>
          )}
          {filtered.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t("models.model")}</th>
                    <th>{t("models.engine")}</th>
                    <th>{t("common.status")}</th>
                    <th className="col-actions">{t("common.actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((m) => {
                    const running = loaded.has(m.id);
                    const engInfo = resolveEngineInfo(m);
                    const labels = (m.labels || []).filter((l) => CAP_LABELS.has(l.toLowerCase()));
                    return (
                      <tr key={m.id}>
                        <td>
                          <div className="row nowrap" style={{ gap: 8 }}>
                            <span className={`status-dot ${running ? "ok" : ""}`} />
                            <span className="cell-truncate" title={m.id}>
                              <strong>{m.id}</strong>
                            </span>
                          </div>
                          {(m.size || labels.length > 0) && (
                            <div className="model-meta" style={{ paddingLeft: 15 }}>
                              {m.size ? <span className="mono" style={{ fontSize: 11 }}>{m.size} GB</span> : null}
                              {labels.map((l) => (
                                <span className="tag muted" key={l}>{l}</span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td>
                          <div className="row nowrap" style={{ gap: 6 }}>
                            <span className={driverBadgeClass(engInfo.driver)}>
                              {driverLabel(engInfo.driver)}
                            </span>
                            {engInfo.name !== driverLabel(engInfo.driver) && (
                              <span className="mono" style={{ fontSize: 11.5 }}>{engInfo.name}</span>
                            )}
                          </div>
                        </td>
                        <td className="nowrap">
                          {running ? (
                            <span className="tag ok">{t("runtime.running")}</span>
                          ) : (
                            <span className="tag">{t("runtime.stopped")}</span>
                          )}
                          {m.update_available && (
                            <span className="tag warn" style={{ marginLeft: 6 }}>
                              {t("engines.stateUpdate")}
                            </span>
                          )}
                        </td>
                        <td className="col-actions">
                          <div className="row">
                            <button className="btn sm" onClick={() => setConfigFor(m.id)}>
                              <SlidersHorizontal size={13} /> {t("models.params")}
                            </button>
                            {running ? (
                              <button className="btn sm" disabled={busy === m.id} onClick={() => stop(m.id)}>
                                <Square size={12} /> {t("runtime.stop")}
                              </button>
                            ) : (
                              <button className="btn sm primary" disabled={busy === m.id} onClick={() => start(m.id)}>
                                <Play size={12} /> {t("runtime.start")}
                              </button>
                            )}
                            {m.update_available && (
                              <button className="btn sm" disabled={busy === m.id} onClick={() => updateModel(m)}>
                                <DownloadCloud size={13} /> {t("engines.update")}
                              </button>
                            )}
                            <button
                              className="btn sm icon-only"
                              onClick={() => setLogsFor(m.id)}
                              title={t("runtime.logs")}
                            >
                              <ScrollText size={14} />
                            </button>
                            <button
                              className="btn sm icon-only"
                              onClick={() => setFilesFor(m.id)}
                              title={t("models.filesTitle")}
                            >
                              <FileText size={14} />
                            </button>
                            <button
                              className="btn sm icon-only"
                              disabled={busy === m.id}
                              onClick={() => removeModel(m)}
                              title={t("common.delete")}
                            >
                              <Trash2 size={14} />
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
      )}

      {tab === "download" && (
        <div className="card">
          <ModelDownload onPulled={loadModels} />
        </div>
      )}

      {configFor && (
        <ModelConfigModal
          modelId={configFor}
          engines={engines}
          recipe={models.find((m) => m.id === configFor)?.recipe}
          onClose={() => setConfigFor(null)}
          onSaved={loadModels}
        />
      )}
      {logsFor && <LogsModal title={logsFor} onClose={() => setLogsFor(null)} />}
      {filesFor && <ModelFilesModal modelId={filesFor} onClose={() => setFilesFor(null)} />}
      <ToastHost toasts={toasts} onRemove={removeToast} />
      <ConfirmHost />
    </>
  );
}
