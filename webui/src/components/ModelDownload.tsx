import { Fragment, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Search, DownloadCloud, ChevronDown, ChevronRight } from "lucide-react";
import { api } from "../api";
import DownloadProgress from "./DownloadProgress";

type Source = "huggingface" | "modelscope";

type SearchResult = {
  repository_id: string;
  description?: string;
  has_gguf?: boolean;
  downloads?: number;
};

type Variant = { name: string; primary_file?: string; files?: string[]; size_bytes?: number; draft_file?: string };
type VariantsResponse = {
  suggested_name?: string;
  recipe?: string;
  variants?: Variant[];
  mmproj_files?: string[];
  draft_files?: string[];
  suggested_labels?: string[];
  error?: string;
};

const gb = (n?: number) => (n && n > 0 ? `${(n / 1e9).toFixed(2)} GB` : "—");

export default function ModelDownload({ onPulled }: { onPulled?: () => void }) {
  const { t } = useTranslation();
  const [source, setSource] = useState<Source>("huggingface");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [variants, setVariants] = useState<VariantsResponse | null>(null);
  const [variantsLoading, setVariantsLoading] = useState(false);
  const [pulling, setPulling] = useState<string | null>(null);
  const reqIdRef = useRef(0);
  // Per-variant registration names, keyed "<repo>:<variant>". Prefilled with a
  // variant-aware default so two quantizations of one repo cannot collide under
  // the same name; the user can still override any of them before pulling.
  const [names, setNames] = useState<Record<string, string>>({});

  const variantSlug = (name: string) =>
    name
      .replace(/\.gguf$/i, "")
      .replace(/[^\w.\-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "");

  const deriveName = (repo: string, variant: string) => {
    const base = (variants?.suggested_name || repo.split("/").pop() || repo).replace(/^user\./, "");
    const slug = variantSlug(variant);
    const bare =
      slug && !base.toLowerCase().endsWith(slug.toLowerCase()) ? `${base}-${slug}` : base;
    return `user.${bare}`;
  };

  const nameFor = (repo: string, variant: string) =>
    names[`${repo}:${variant}`] ?? deriveName(repo, variant);

  const notify = (m: string) => {
    setToast(m);
    setTimeout(() => setToast(""), 2500);
  };

  const doSearch = () => {
    setLoading(true);
    setError("");
    setExpanded(null);
    setVariants(null);
    api
      .registrySearch(source, query, 20)
      .then((r) => setResults((r.results || []) as SearchResult[]))
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  };

  const toggleVariants = (repo: string) => {
    if (expanded === repo) {
      reqIdRef.current += 1;
      setExpanded(null);
      setVariantsLoading(false);
      return;
    }
    const reqId = ++reqIdRef.current;
    setExpanded(repo);
    setVariants(null);
    setVariantsLoading(true);
    api
      .pullVariants(repo, source)
      .then((r) => {
        if (reqId !== reqIdRef.current) return;
        setVariants(r as VariantsResponse);
      })
      .catch((e) => {
        if (reqId !== reqIdRef.current) return;
        setVariants({ error: String(e) });
      })
      .finally(() => {
        if (reqId !== reqIdRef.current) return;
        setVariantsLoading(false);
      });
  };

  const doPull = async (repo: string, variantName: string, requestedName: string) => {
    // This is a model *registration* (it carries recipe/checkpoint), and the
    // server requires registered definitions to live under the user.* namespace.
    const trimmed = requestedName.trim();
    const name = trimmed.startsWith("user.") ? trimmed : `user.${trimmed}`;
    // The download engine only fetches the files listed in the registration's
    // checkpoints. Include the multimodal projector and the matching MTP/DFlash
    // draft so a single click gets a complete model, not just the main GGUF.
    const checkpoints: Record<string, string> = { main: `${repo}:${variantName}` };
    const mmproj = variants?.mmproj_files?.[0];
    if (mmproj) checkpoints.mmproj = `${repo}:${mmproj}`;
    const selectedVariant = variants?.variants?.find((v) => v.name === variantName);
    const draft = selectedVariant?.draft_file
      || (variants?.draft_files?.length === 1 ? variants.draft_files[0] : undefined);
    if (draft) checkpoints.draft = `${repo}:${draft}`;
    setPulling(`${repo}:${variantName}`);
    try {
      await api.pull({
        model: name,
        checkpoint: checkpoints.main,
        checkpoints,
        source,
        recipe: variants?.recipe || "llamacpp",
        ...(variants?.suggested_labels?.length ? { labels: variants.suggested_labels } : {}),
      });
      notify(t("download.pulled"));
    } catch (e) {
      setError(String(e));
    } finally {
      setPulling(null);
    }
  };

  return (
    <div>
      <DownloadProgress type="model" onFinished={onPulled} />
      <div className="row" style={{ marginBottom: 8 }}>
        <select value={source} onChange={(e) => setSource(e.target.value as Source)} style={{ width: 200 }}>
          <option value="huggingface">HuggingFace（hf-mirror）</option>
          <option value="modelscope">ModelScope</option>
        </select>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && query.trim().length >= 3 && doSearch()}
          placeholder={t("download.query")}
        />
        <button className="btn primary" onClick={doSearch} disabled={loading || query.trim().length < 3}>
          <Search size={15} /> {t("download.searchBtn")}
        </button>
      </div>
      {error && <div className="banner err">{error}</div>}
      {loading && <div className="hint">{t("common.loading")}</div>}
      {!loading && results.length === 0 && <div className="hint">{t("download.hint")}</div>}
      {results.length > 0 && (
        <table>
          <thead>
            <tr>
              <th style={{ width: 30 }} />
              <th>{t("download.repo")}</th>
              <th>GGUF</th>
              <th>{t("download.downloads")}</th>
            </tr>
          </thead>
          <tbody>
            {results.map((r) => {
              const repo = r.repository_id;
              const open = expanded === repo;
              return (
                <Fragment key={repo}>
                  <tr className="param-row" onClick={() => toggleVariants(repo)}>
                    <td>{open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</td>
                    <td>
                      <div className="cell-truncate" title={repo}>
                        <strong>{repo}</strong>
                      </div>
                    </td>
                    <td>{r.has_gguf ? <span className="tag ok">gguf</span> : <span className="tag">—</span>}</td>
                    <td className="mono">{r.downloads ?? "—"}</td>
                  </tr>
                  {open && (
                    <tr>
                      <td />
                      <td colSpan={3}>
                        {variantsLoading && <div className="hint">{t("common.loading")}</div>}
                        {variants?.error && <div className="banner err">{variants.error}</div>}
                        {!variantsLoading && variants && !variants.error && (variants.variants?.length ?? 0) === 0 && (
                          <div className="hint">{t("download.noVariants")}</div>
                        )}
                        {variants && !variants.error && (variants.variants?.length ?? 0) > 0 && (
                          <table>
                            <thead>
                              <tr>
                                <th>{t("download.variant")}</th>
                                <th>File</th>
                                <th>{t("download.size")}</th>
                                <th>{t("download.modelName")}</th>
                                <th style={{ width: 110 }} />
                              </tr>
                            </thead>
                            <tbody>
                              {variants.variants!.map((v) => (
                                <tr key={v.name}>
                                  <td><strong>{v.name}</strong></td>
                                  <td className="mono">
                                    <span className="cell-truncate" title={v.primary_file || (v.files || []).join(", ")}>
                                      {v.primary_file || (v.files || []).join(", ")}
                                    </span>
                                  </td>
                                  <td className="mono">{gb(v.size_bytes)}</td>
                                  <td>
                                    <input
                                      value={nameFor(repo, v.name)}
                                      title={t("download.modelNameHint")}
                                      onChange={(e) =>
                                        setNames({ ...names, [`${repo}:${v.name}`]: e.target.value })
                                      }
                                      style={{ minWidth: 240 }}
                                    />
                                  </td>
                                  <td className="col-actions">
                                    <button
                                      className="btn sm primary"
                                      disabled={pulling === `${repo}:${v.name}` || !nameFor(repo, v.name).trim()}
                                      onClick={() => doPull(repo, v.name, nameFor(repo, v.name))}
                                    >
                                      <DownloadCloud size={14} /> {t("download.pull")}
                                    </button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
