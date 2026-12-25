import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { Send, ScrollText, X, RefreshCw, Square, Trash2, SlidersHorizontal } from "lucide-react";
import { api, apiUrl, type ModelInfo, type ModelTelemetry, type Stats } from "../api";
import MarkdownContent from "../components/MarkdownContent";
import { useLogStream } from "../utils/logStream";

type Msg = {
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  model?: string;
  stats?: ModelTelemetry;
};

// Backends report thinking either in the OpenAI extension field
// (message/delta `reasoning_content`, which gufo uses) or inline as a
// <think>…</think> block in the content (llama.cpp-style templates). Accept
// both; an unterminated block still streams as thinking while it arrives.
function splitThinking(content: string, reasoning?: string): { reasoning: string; content: string } {
  if (reasoning && reasoning.trim()) return { reasoning, content };
  const closed = /^\s*<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>\s*/i.exec(content);
  if (closed) return { reasoning: closed[1], content: content.slice(closed[0].length) };
  const open = /^\s*<think(?:ing)?>([\s\S]*)$/i.exec(content);
  if (open) return { reasoning: open[1], content: "" };
  return { reasoning: "", content };
}

function ThinkingBlock({ text, live }: { text: string; live: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);
  // Expanded while the answer is being produced, collapsed once it is done, so
  // the answer is what stays on screen.
  useEffect(() => setOpen(live), [live]);
  return (
    <div className={`thinking${open ? " open" : ""}`}>
      <button type="button" className="thinking-head" onClick={() => setOpen((v) => !v)}>
        <span className="thinking-caret">{open ? "▾" : "▸"}</span>
        <span>{live ? t("chat.thinkingLive") : t("chat.thinking")}</span>
        <span className="thinking-meta">{text.length} {t("chat.thinkingChars")}</span>
      </button>
      {open && <div className="thinking-body">{text}</div>}
    </div>
  );
}

const apiKey = () => localStorage.getItem("apiKey") || "lemonade";

const fmt = (n: number | undefined, digits = 1) =>
  typeof n === "number" && Number.isFinite(n) ? n.toFixed(digits) : "—";

function StatLine({ s }: { s: ModelTelemetry }) {
  const { t } = useTranslation();
  const draftPct =
    s.draft_n > 0 ? `${((s.draft_n_accepted / s.draft_n) * 100).toFixed(0)}%` : null;
  const promptTok = s.prompt_tokens > 0 ? s.prompt_tokens : s.input_tokens;
  return (
    <div className="chat-stats mono">
      <span>{t("chat.thisRequest")}:</span>
      <span>
        {t("chat.prefill")} {fmt(s.prefill_tokens_per_second)} {t("chat.tps")}
      </span>
      <span>
        {t("chat.decode")} {fmt(s.tokens_per_second)} {t("chat.tps")}
      </span>
      <span>
        {t("chat.ttft")} {fmt(s.time_to_first_token, 2)} s
      </span>
      {draftPct && (
        <span>
          {t("chat.draft")} {draftPct} ({s.draft_n_accepted}/{s.draft_n})
        </span>
      )}
      <span>
        {t("chat.promptTok")} {promptTok}
        {typeof s.cache_tokens === "number" ? ` (${t("chat.cached")} ${s.cache_tokens})` : ""}
      </span>
      <span>
        {t("chat.genTok")} {s.output_tokens}
      </span>
    </div>
  );
}

export default function ChatPage() {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const requestedModel = searchParams.get("model") || "";
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [running, setRunning] = useState<Set<string>>(new Set());
  const [model, setModel] = useState("");
  const [messages, setMessages] = useState<Msg[]>(() => {
    try {
      const raw = localStorage.getItem("chat.messages");
      return raw ? (JSON.parse(raw) as Msg[]) : [];
    } catch {
      return [];
    }
  });
  const [systemPrompt, setSystemPrompt] = useState(() => localStorage.getItem("chat.system") || "");
  const [temperature, setTemperature] = useState(() => localStorage.getItem("chat.temperature") || "");
  const [topP, setTopP] = useState(() => localStorage.getItem("chat.topP") || "");
  const [showParams, setShowParams] = useState(false);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState("");
  const [logsOpen, setLogsOpen] = useState(false);
  const [autoLog, setAutoLog] = useState(true);
  const logStream = useLogStream(logsOpen && autoLog);
  const logs = logStream.lines;
  const [totals, setTotals] = useState<Stats | null>(null);

  const logBox = useRef<HTMLDivElement>(null);
  const chatBox = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Only models that are present locally make sense to send to; keep the whole
  // list when the server does not report the flag.
  const selectable = useMemo(() => {
    const local = models.filter((m) => m.downloaded !== false);
    return local.length > 0 ? local : models;
  }, [models]);

  const loadModels = async () => {
    // Fetch health first: if a model is already loaded, the chat test should
    // default to it rather than to the first local model.
    let runningNames: string[] = [];
    try {
      const h = await api.health();
      const v = h.all_models_loaded;
      const arr = Array.isArray(v) ? v : v ? [v] : [];
      runningNames = arr
        .map((x) => (x as { model_name?: string })?.model_name || "")
        .filter(Boolean);
      setRunning(new Set(runningNames));
    } catch {
      /* health is optional */
    }
    try {
      const r = await api.listModels();
      const list = r.data || [];
      setModels(list);
      const local = list.filter((m) => m.downloaded !== false);
      const candidates = local.length > 0 ? local : list;
      // Keep an explicit user choice; otherwise honor ?model=, then a loaded model.
      setModel((cur) => {
        if (cur) return cur;
        if (requestedModel && list.some((m) => m.id === requestedModel)) return requestedModel;
        return runningNames[0] || candidates[0]?.id || "";
      });
    } catch (e) {
      setError(String(e));
    }
    api.stats().then(setTotals).catch(() => {});
  };
  useEffect(() => {
    loadModels();
  }, []);

  useEffect(() => {
    if (requestedModel) {
      setModel(requestedModel);
    }
  }, [requestedModel]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (logBox.current) logBox.current.scrollTop = logBox.current.scrollHeight;
  }, [logs]);
  useEffect(() => {
    if (chatBox.current) chatBox.current.scrollTop = chatBox.current.scrollHeight;
  }, [messages]);

  useEffect(() => {
    localStorage.setItem("chat.messages", JSON.stringify(messages));
  }, [messages]);

  useEffect(() => {
    localStorage.setItem("chat.system", systemPrompt);
    localStorage.setItem("chat.temperature", temperature);
    localStorage.setItem("chat.topP", topP);
  }, [systemPrompt, temperature, topP]);

  const stop = () => {
    abortRef.current?.abort();
    abortRef.current = null;
  };

  const send = async () => {
    if (!model || !input.trim() || streaming) return;
    const userMsg: Msg = { role: "user", content: input.trim() };
    const history = [...messages, userMsg];
    const sentModel = model;
    setMessages([...history, { role: "assistant", content: "", model: sentModel }]);
    setInput("");
    setStreaming(true);
    setError("");
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const sys = systemPrompt.trim()
        ? [{ role: "system", content: systemPrompt.trim() }]
        : [];
      const apiMessages = [
        ...sys,
        ...history.map((m) =>
          m.role === "assistant" && m.reasoning && m.reasoning.trim()
            ? { role: m.role, content: m.content, reasoning_content: m.reasoning }
            : { role: m.role, content: m.content },
        ),
      ];
      const body: Record<string, unknown> = { model: sentModel, messages: apiMessages, stream: true };
      const temp = Number(temperature);
      if (temperature.trim() !== "" && Number.isFinite(temp)) body.temperature = temp;
      const tp = Number(topP);
      if (topP.trim() !== "" && Number.isFinite(tp)) body.top_p = tp;
      const res = await fetch(apiUrl("/chat/completions"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey()}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`${res.status} ${res.statusText}: ${await res.text().catch(() => "")}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let assistant = "";
      let thinking = "";
      let buf = "";
      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) return;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") return;
        try {
          const j = JSON.parse(data);
          const choice = j.choices?.[0] || {};
          const delta = choice.delta || choice.message || {};
          // gufo: thinking arrives as delta.reasoning_content; llama.cpp
          // templates may put it in the content stream instead.
          const think = typeof delta.reasoning_content === "string" ? delta.reasoning_content
            : typeof delta.reasoning === "string" ? delta.reasoning : "";
          const content = typeof delta.content === "string" ? delta.content : "";
          if (!think && !content) return;
          thinking += think;
          assistant += content;
          setMessages([
            ...history,
            { role: "assistant", content: assistant, reasoning: thinking, model: sentModel },
          ]);
        } catch {
          /* ignore partial */
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines) handleLine(line);
      }
      if (buf) handleLine(buf); // stream ended without a trailing newline

      // Attach the rates of this request to the message that was just produced.
      try {
        const stats = await api.stats();
        setTotals(stats);
        const perModel = stats.models?.[sentModel] ?? stats;
        setMessages((cur) => {
          const next = [...cur];
          for (let i = next.length - 1; i >= 0; i--) {
            if (next[i].role === "assistant") {
              next[i] = { ...next[i], stats: perModel };
              break;
            }
          }
          return next;
        });
      } catch {
        /* stats are optional */
      }
    } catch (e) {
      if ((e as Error)?.name === "AbortError") {
        // Keep whatever was produced before the user stopped it.
      } else {
        setError(String(e));
        setMessages(history);
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
      loadModels();
    }
  };

  const totalDraftPct =
    totals && totals.draft_n_total > 0
      ? `${((totals.draft_n_accepted_total / totals.draft_n_total) * 100).toFixed(0)}%`
      : null;
  // Time-weighted over the requests this client sent: processed tokens / summed
  // backend seconds (input_tokens_total counts processed tokens, not the cached
  // prefix, so a cache hit does not dilute the rate).
  const sessionPrefill =
    totals && totals.prompt_seconds_total > 0
      ? totals.input_tokens_total / totals.prompt_seconds_total
      : undefined;
  const sessionDecode =
    totals && totals.predicted_seconds_total > 0
      ? totals.output_tokens_total / totals.predicted_seconds_total
      : undefined;
  const engine = totals?.engine?.[model];

  return (
    <>
      <div className="page-head">
        <div>
          <h2>{t("chat.title")}</h2>
          <p>{t("chat.desc")}</p>
        </div>
      </div>

      <div className="chat-bar">
        <div className="row" style={{ alignItems: "flex-end" }}>
          <label className="field" style={{ marginBottom: 0, flex: 1, minWidth: 220 }}>
            <span>{t("chat.model")}</span>
            <select value={model} onChange={(e) => setModel(e.target.value)} style={{ height: 34 }}>
              {selectable.map((m) => (
                <option key={m.id} value={m.id}>
                  {running.has(m.id) ? "● " : ""}{m.id}
                  {running.has(m.id) ? `  (${t("runtime.running")})` : ""}
                </option>
              ))}
            </select>
          </label>
          <button className="btn sm" style={{ height: 34 }} onClick={loadModels}>
            <RefreshCw size={14} /> {t("common.refresh")}
          </button>
          <button
            className={`btn sm${showParams ? " primary" : ""}`}
            style={{ height: 34 }}
            onClick={() => setShowParams((v) => !v)}
          >
            <SlidersHorizontal size={14} /> {t("chat.params")}
          </button>
          <button
            className="btn sm icon-only"
            style={{ height: 34, width: 34 }}
            onClick={() => setMessages([])}
            disabled={messages.length === 0}
            title={t("chat.clear")}
          >
            <Trash2 size={14} />
          </button>
          <button
            className={`btn sm${logsOpen ? " primary" : ""}`}
            style={{ height: 34 }}
            onClick={() => setLogsOpen((v) => !v)}
          >
            <ScrollText size={14} /> {logsOpen ? t("chat.hideLogs") : t("chat.showLogs")}
          </button>
        </div>
        {showParams && (
          <div className="chat-params">
            <label className="field">
              <span>{t("chat.system")}</span>
              <textarea
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                placeholder={t("chat.systemPlaceholder")}
                rows={2}
              />
            </label>
            <div className="row">
              <label className="field" style={{ flex: 1 }}>
                <span>{t("chat.temperature")}</span>
                <input
                  className="mono"
                  value={temperature}
                  onChange={(e) => setTemperature(e.target.value)}
                  placeholder="0.7"
                />
              </label>
              <label className="field" style={{ flex: 1 }}>
                <span>{t("chat.topP")}</span>
                <input className="mono" value={topP} onChange={(e) => setTopP(e.target.value)} placeholder="0.95" />
              </label>
            </div>
          </div>
        )}
        {totals && totals.request_count_total > 0 && (
          <div className="chat-stats mono" style={{ marginTop: 8 }}>
            <span>
              {t("chat.session")}: {t("chat.requests")} {totals.request_count_total}
            </span>
            <span>
              {t("chat.promptTok")} {totals.prompt_tokens_total}
            </span>
            <span>
              {t("chat.genTok")} {totals.output_tokens_total}
            </span>
            {totalDraftPct && (
              <span>
                {t("chat.draft")} {totalDraftPct}
              </span>
            )}
          </div>
        )}
        {(sessionPrefill !== undefined || sessionDecode !== undefined) && (
          <div className="chat-stats mono" style={{ marginTop: 4 }}>
            <span>{t("chat.avgSession")}:</span>
            <span>
              {t("chat.prefill")} {fmt(sessionPrefill)} {t("chat.tps")}
            </span>
            <span>
              {t("chat.decode")} {fmt(sessionDecode)} {t("chat.tps")}
            </span>
          </div>
        )}
        {engine && (
          <div className="chat-stats mono" style={{ marginTop: 4 }}>
            <span>
              {t("chat.avgEngine")} ({t("chat.sinceLoad")}):
            </span>
            <span>
              {t("chat.prefill")} {fmt(engine.prefill_tokens_per_second)} {t("chat.tps")}
            </span>
            <span>
              {t("chat.decode")} {fmt(engine.tokens_per_second)} {t("chat.tps")}
            </span>
          </div>
        )}
      </div>

      <div className={`chat-layout${logsOpen ? " with-logs" : ""}`}>
        <div className="card chat-main">
          <div className="chat-msgs" ref={chatBox}>
            {messages.length === 0 && <div className="hint">{t("chat.empty")}</div>}
            {messages.map((m, i) => {
              const isLast = i === messages.length - 1;
              const split = m.role === "assistant"
                ? splitThinking(m.content, m.reasoning)
                : { reasoning: "", content: m.content };
              return (
                <div key={i} className={`chat-msg ${m.role}`}>
                  <div className="chat-role">{m.role === "user" ? t("chat.you") : m.model || model}</div>
                  <div className="chat-text">
                    {split.reasoning && (
                      <ThinkingBlock text={split.reasoning} live={streaming && isLast && !split.content} />
                    )}
                    {m.role === "assistant" && split.content ? (
                      <MarkdownContent content={split.content} />
                    ) : (
                      split.content || (streaming && isLast ? "…" : "")
                    )}
                  </div>
                  {m.stats && <StatLine s={m.stats} />}
                </div>
              );
            })}
          </div>
          {error && <div className="banner err" style={{ marginTop: 8, marginBottom: 0 }}>{error}</div>}
          <div className="row chat-input">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              placeholder={t("chat.placeholder")}
              rows={2}
            />
            {streaming ? (
              <button className="btn" onClick={stop}>
                <Square size={15} /> {t("chat.stop")}
              </button>
            ) : (
              <button className="btn primary" onClick={send} disabled={!model || !input.trim()}>
                <Send size={15} /> {t("chat.send")}
              </button>
            )}
          </div>
        </div>

        {logsOpen && (
          <div className="card chat-logs">
            <div className="row between" style={{ marginBottom: 8 }}>
              <strong>{t("logs.title")}</strong>
              <div className="row">
                <button className="btn sm" onClick={() => setAutoLog((a) => !a)}>
                  {autoLog ? t("logs.pause") : t("logs.resume")}
                </button>
                <button className="btn ghost sm" onClick={() => setLogsOpen(false)}>
                  <X size={14} />
                </button>
              </div>
            </div>
            <div className="logbox" ref={logBox}>
              {logs.length === 0 && <div className="hint">{t("common.empty")}</div>}
              {logs.map((l, i) => (
                <div key={i} className={`logline sev-${(l.severity || "").toLowerCase()}`}>
                  <span className="mono">{l.timestamp}</span> <span className="mono">[{l.tag}]</span> {l.line}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </>
  );
}
