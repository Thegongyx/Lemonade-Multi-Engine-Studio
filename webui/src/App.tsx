import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { Boxes, Cpu, SlidersHorizontal, Globe, MessageSquare, Settings, Sun, Moon } from "lucide-react";
import { api } from "./api";
import { useUiStore } from "./store/uiStore";
import EnginesPage from "./pages/EnginesPage";
import ModelsPage from "./pages/ModelsPage";
import ChatPage from "./pages/ChatPage";
import RuntimePage from "./pages/RuntimePage";
import SettingsPage from "./pages/SettingsPage";

function Sidebar() {
  const { t, i18n } = useTranslation();
  const { theme, toggleTheme, connected, runningCount, serverVersion, setHealthSummary } = useUiStore();

  useEffect(() => {
    let alive = true;
    const poll = () => {
      api
        .health()
        .then((h) => {
          if (!alive) return;
          const v = h.all_models_loaded;
          const arr = Array.isArray(v) ? v : v ? [v] : [];
          setHealthSummary(true, arr.length, h.version);
        })
        .catch(() => {
          if (!alive) return;
          setHealthSummary(false, 0);
        });
    };
    poll();
    const id = setInterval(poll, 5000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [setHealthSummary]);

  const nav = [
    { to: "/models", label: t("nav.models"), icon: <SlidersHorizontal size={15} />, badge: runningCount > 0 ? runningCount : undefined },
    { to: "/chat", label: t("nav.chat"), icon: <MessageSquare size={15} /> },
    { to: "/engines", label: t("nav.engines"), icon: <Boxes size={15} /> },
    { to: "/runtime", label: t("nav.runtime"), icon: <Cpu size={15} /> },
    { to: "/settings", label: t("nav.settings"), icon: <Settings size={15} /> },
  ];

  const toggleLang = () => {
    const next = i18n.language.startsWith("zh") ? "en" : "zh";
    i18n.changeLanguage(next);
    localStorage.setItem("lang", next);
  };

  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="logo">L</div>
        <div style={{ minWidth: 0 }}>
          <h1>{t("app.title")}</h1>
          <p>{t("app.subtitle")}</p>
        </div>
      </div>

      <nav className="nav-section">
        {nav.map((n) => (
          <NavLink
            key={n.to}
            to={n.to}
            className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}
          >
            {n.icon}
            <span>{n.label}</span>
            {n.badge !== undefined && <span className="nav-badge">{n.badge}</span>}
          </NavLink>
        ))}
      </nav>

      <div className="sidebar-status">
        <div className="sidebar-status-row">
          <span className="row nowrap" style={{ gap: 6 }}>
            <span className={`status-dot ${connected ? "ok" : "err"}`} />
            <span>{connected ? t("common.online") : t("common.offline")}</span>
          </span>
          {serverVersion && <span className="mono" style={{ fontSize: 10.5 }}>v{serverVersion}</span>}
        </div>
        <div className="sidebar-status-row" style={{ color: "var(--text-muted)", fontSize: 11 }}>
          <span>{t("models.statRunning")}</span>
          <span className="mono" style={{ fontSize: 11, color: runningCount > 0 ? "var(--ok)" : "var(--text-muted)" }}>
            {runningCount}
          </span>
        </div>
      </div>

      <div className="sidebar-foot">
        <button className="btn ghost sm" onClick={toggleLang} title={t("common.language")}>
          <Globe size={14} />
          {i18n.language.startsWith("zh") ? "中文" : "EN"}
        </button>
        <button
          className="btn ghost sm"
          onClick={toggleTheme}
          title={theme === "dark" ? t("settings.light") : t("settings.dark")}
        >
          {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
          {theme === "dark" ? t("settings.light") : t("settings.dark")}
        </button>
      </div>
    </aside>
  );
}

export default function App() {
  const theme = useUiStore((s) => s.theme);
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  return (
    <div className="app">
      <Sidebar />
      <main className="main">
        <div className="page-container">
          <Routes>
            <Route path="/" element={<Navigate to="/models" replace />} />
            <Route path="/engines" element={<EnginesPage />} />
            <Route path="/models" element={<ModelsPage />} />
            <Route path="/chat" element={<ChatPage />} />
            <Route path="/runtime" element={<RuntimePage />} />
            <Route path="/settings" element={<SettingsPage />} />
          </Routes>
        </div>
      </main>
    </div>
  );
}
