import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Save, Plug, Sun, Moon, Globe } from "lucide-react";
import { useUiStore } from "../store/uiStore";

export default function SettingsPage() {
  const { t, i18n } = useTranslation();
  const { theme, setTheme } = useUiStore();
  const [apiKey, setApiKey] = useState(localStorage.getItem("apiKey") || "lemonade");
  const [baseUrl, setBaseUrl] = useState(localStorage.getItem("serverBaseUrl") || "");
  const [testMsg, setTestMsg] = useState("");
  const [testOk, setTestOk] = useState<boolean | null>(null);
  const [testing, setTesting] = useState(false);
  const [saved, setSaved] = useState(false);

  const save = () => {
    localStorage.setItem("apiKey", apiKey.trim() || "lemonade");
    localStorage.setItem("serverBaseUrl", baseUrl.trim());
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  };

  const test = async () => {
    setTesting(true);
    setTestMsg("");
    setTestOk(null);
    try {
      const base = baseUrl.trim().replace(/\/$/, "");
      const key = apiKey.trim() || "lemonade";
      const res = await fetch(`${base}/api/v1/health`, {
        headers: { Authorization: `Bearer ${key}` },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`${res.status} ${res.statusText}${text ? `: ${text}` : ""}`);
      }
      const h = (await res.json()) as { version?: string };
      setTestOk(true);
      setTestMsg(`${t("settings.connected")}${h.version ? ` · v${h.version}` : ""}`);
    } catch (e) {
      setTestOk(false);
      setTestMsg(`${t("settings.failed")}: ${String(e)}`);
    } finally {
      setTesting(false);
    }
  };

  const setLang = (lang: "zh" | "en") => {
    i18n.changeLanguage(lang);
    localStorage.setItem("lang", lang);
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h2>{t("settings.title")}</h2>
          <p>{t("settings.desc")}</p>
        </div>
      </div>

      <div className="card" style={{ maxWidth: 680 }}>
        <h3>{t("settings.connectionSection")}</h3>
        <label className="field">
          <span>{t("settings.apiKey")}</span>
          <input
            className="mono"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="lemonade"
          />
          <div className="hint">{t("settings.apiKeyHint")}</div>
        </label>

        <label className="field">
          <span>{t("settings.baseUrl")}</span>
          <input
            className="mono"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="http://localhost:13310"
          />
          <div className="hint">{t("settings.baseUrlHint")}</div>
        </label>

        <div className="row between" style={{ marginTop: 12 }}>
          <div className="row">
            <button className="btn sm" onClick={test} disabled={testing}>
              <Plug size={14} /> {t("settings.test")}
            </button>
            {testMsg && (
              <span className={`tag ${testOk ? "ok" : "err"}`}>{testMsg}</span>
            )}
          </div>
          <button className="btn primary sm" onClick={save}>
            <Save size={14} /> {saved ? t("common.saved") : t("common.save")}
          </button>
        </div>
      </div>

      <div className="card" style={{ maxWidth: 680 }}>
        <h3>{t("settings.appearanceSection")}</h3>
        <div className="cfg-row">
          <div className="cfg-label">
            <strong style={{ fontSize: 13 }}>{t("settings.theme")}</strong>
            <div className="hint">{t("settings.themeHint")}</div>
          </div>
          <div className="cfg-input" style={{ alignItems: "flex-end" }}>
            <div className="theme-switch">
              <button
                className={`sub-tab${theme === "dark" ? " active" : ""}`}
                onClick={() => setTheme("dark")}
              >
                <span className="row nowrap" style={{ gap: 5 }}>
                  <Moon size={13} /> {t("settings.dark")}
                </span>
              </button>
              <button
                className={`sub-tab${theme === "light" ? " active" : ""}`}
                onClick={() => setTheme("light")}
              >
                <span className="row nowrap" style={{ gap: 5 }}>
                  <Sun size={13} /> {t("settings.light")}
                </span>
              </button>
            </div>
          </div>
        </div>

        <div className="cfg-row">
          <div className="cfg-label">
            <strong style={{ fontSize: 13 }}>{t("common.language")}</strong>
            <div className="hint">{t("settings.languageHint")}</div>
          </div>
          <div className="cfg-input" style={{ alignItems: "flex-end" }}>
            <div className="theme-switch">
              <button
                className={`sub-tab${i18n.language.startsWith("zh") ? " active" : ""}`}
                onClick={() => setLang("zh")}
              >
                <span className="row nowrap" style={{ gap: 5 }}>
                  <Globe size={13} /> 中文
                </span>
              </button>
              <button
                className={`sub-tab${!i18n.language.startsWith("zh") ? " active" : ""}`}
                onClick={() => setLang("en")}
              >
                <span className="row nowrap" style={{ gap: 5 }}>
                  <Globe size={13} /> English
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
