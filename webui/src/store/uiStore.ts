import { create } from "zustand";

export type ThemeMode = "dark" | "light";

function readInitialTheme(): ThemeMode {
  const urlTheme = new URLSearchParams(window.location.search).get("theme");
  if (urlTheme === "light" || urlTheme === "dark") {
    localStorage.setItem("theme", urlTheme);
    return urlTheme;
  }
  const saved = localStorage.getItem("theme");
  if (saved === "light" || saved === "dark") return saved;
  // Migrate legacy themes ("nordic", "film") to the unified dark theme.
  if (saved) localStorage.setItem("theme", "dark");
  return "dark";
}

function applyTheme(theme: ThemeMode) {
  document.documentElement.setAttribute("data-theme", theme);
}

type UiState = {
  theme: ThemeMode;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  connected: boolean;
  runningCount: number;
  serverVersion: string;
  setHealthSummary: (connected: boolean, runningCount: number, version?: string) => void;
};

const initialTheme = readInitialTheme();
applyTheme(initialTheme);

export const useUiStore = create<UiState>((set) => ({
  theme: initialTheme,
  setTheme: (theme) => {
    localStorage.setItem("theme", theme);
    applyTheme(theme);
    set({ theme });
  },
  toggleTheme: () =>
    set((s) => {
      const next: ThemeMode = s.theme === "dark" ? "light" : "dark";
      localStorage.setItem("theme", next);
      applyTheme(next);
      return { theme: next };
    }),
  connected: true,
  runningCount: 0,
  serverVersion: "",
  setHealthSummary: (connected, runningCount, version) =>
    set((s) => ({
      connected,
      runningCount,
      serverVersion: version ?? s.serverVersion,
    })),
}));
