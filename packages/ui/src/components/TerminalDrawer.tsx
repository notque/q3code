import type { ServerEvent } from "@q3code/contracts";
import type { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "@xterm/addon-search";
import type { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { ChevronDown, ChevronUp, Plus, Terminal as TerminalIcon, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Q3Client, createRequestId } from "../api/client.js";

export interface TerminalTab {
  sessionId: string;
  label: string;
  worktreeKey: string;
  outputBuffer: string;
}

export interface TerminalDrawerProps {
  client: Q3Client;
  projectId: string | null;
  threadId: string | null;
  worktreeLabel: string;
  isOpen: boolean;
  onToggleOpen: () => void;
}

function canUseXtermCanvas(): boolean {
  if (
    typeof document === "undefined" ||
    typeof window === "undefined" ||
    typeof ResizeObserver === "undefined"
  ) {
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    return canvas.getContext("2d") !== null;
  } catch {
    return false;
  }
}

export function TerminalDrawer({
  client,
  projectId,
  threadId,
  worktreeLabel,
  isOpen,
  onToggleOpen,
}: TerminalDrawerProps) {
  const [tabs, setTabs] = useState<TerminalTab[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [fallbackCommand, setFallbackCommand] = useState("");
  const hostRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const tabsRef = useRef<TerminalTab[]>(tabs);
  const [supportsCanvas] = useState<boolean>(() => canUseXtermCanvas());

  activeSessionIdRef.current = activeSessionId;
  tabsRef.current = tabs;

  const openNewTab = useCallback(async () => {
    if (!projectId) return;
    const res = await client.request<{ sessionId: string }>({
      id: createRequestId("term-open"),
      method: "terminal.open",
      params: {
        projectId,
        threadId: threadId ?? undefined,
        cols: 100,
        rows: 24,
      },
    });
    if (res.ok && res.result?.sessionId) {
      const sessionId = res.result.sessionId;
      setTabs((prev) => [
        ...prev,
        {
          sessionId,
          label: `${worktreeLabel} #${prev.length + 1}`,
          worktreeKey: worktreeLabel,
          outputBuffer: "",
        },
      ]);
      setActiveSessionId(sessionId);
    }
  }, [client, projectId, threadId, worktreeLabel]);

  const closeTab = useCallback(
    async (sessionId: string) => {
      await client.request({
        id: createRequestId("term-close"),
        method: "terminal.close",
        params: { sessionId },
      });
      setTabs((prev) => {
        const next = prev.filter((tab) => tab.sessionId !== sessionId);
        if (activeSessionIdRef.current === sessionId) {
          setActiveSessionId(next[next.length - 1]?.sessionId ?? null);
        }
        return next;
      });
    },
    [client],
  );

  // Subscribe to terminal.event server events
  useEffect(() => {
    return client.subscribe((ev: ServerEvent) => {
      if (ev.type !== "terminal.event") return;
      const { sessionId, type, data, exitCode } = ev.event;
      if (type === "data" && data) {
        setTabs((prev) =>
          prev.map((tab) =>
            tab.sessionId === sessionId ? { ...tab, outputBuffer: tab.outputBuffer + data } : tab,
          ),
        );
        if (sessionId === activeSessionIdRef.current && xtermRef.current) {
          xtermRef.current.write(data);
        }
      } else if (type === "exit") {
        const notice = `\r\n[process exited with code ${exitCode ?? 0}]\r\n`;
        setTabs((prev) =>
          prev.map((tab) =>
            tab.sessionId === sessionId ? { ...tab, outputBuffer: tab.outputBuffer + notice } : tab,
          ),
        );
        if (sessionId === activeSessionIdRef.current && xtermRef.current) {
          xtermRef.current.write(notice);
        }
      }
    });
  }, [client]);

  // Auto-open first terminal tab when drawer opens and no tab exists
  useEffect(() => {
    if (isOpen && projectId && tabs.length === 0) {
      void openNewTab();
    }
  }, [isOpen, projectId, tabs.length, openNewTab]);

  // Mount xterm.js lazily when canvas is available and drawer is open
  useEffect(() => {
    if (!isOpen || !supportsCanvas || !hostRef.current || !activeSessionId) {
      return;
    }

    let cancelled = false;
    let cleanup: (() => void) | null = null;
    const hostEl = hostRef.current;

    void (async () => {
      const [
        { Terminal: XTermCtor },
        { FitAddon: FitAddonCtor },
        { SearchAddon: SearchAddonCtor },
        { WebLinksAddon: WebLinksAddonCtor },
      ] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/addon-search"),
        import("@xterm/addon-web-links"),
      ]);

      if (cancelled) return;

      const term = new XTermCtor({
        cursorBlink: true,
        fontFamily:
          'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
        fontSize: 12,
        theme: {
          background: "#0c0e12",
          foreground: "#e6edf3",
          cursor: "#10b981",
          selectionBackground: "rgba(16, 185, 129, 0.25)",
        },
      });
      const fitAddon = new FitAddonCtor();
      const searchAddon = new SearchAddonCtor();
      const webLinksAddon = new WebLinksAddonCtor();

      term.loadAddon(fitAddon);
      term.loadAddon(searchAddon);
      term.loadAddon(webLinksAddon);
      term.open(hostEl);
      fitAddon.fit();

      xtermRef.current = term;
      fitAddonRef.current = fitAddon;
      searchAddonRef.current = searchAddon;

      const existingTab = tabsRef.current.find((t) => t.sessionId === activeSessionId);
      if (existingTab?.outputBuffer) {
        term.write(existingTab.outputBuffer);
      }

      const dataDisposable = term.onData((data) => {
        void client.request({
          id: createRequestId("term-write"),
          method: "terminal.write",
          params: { sessionId: activeSessionId, data },
        });
      });

      const resizeObserver = new ResizeObserver(() => {
        try {
          fitAddon.fit();
          void client.request({
            id: createRequestId("term-resize"),
            method: "terminal.resize",
            params: {
              sessionId: activeSessionId,
              cols: term.cols,
              rows: term.rows,
            },
          });
        } catch {
          // Ignore resize errors while hidden
        }
      });
      resizeObserver.observe(hostEl);

      cleanup = () => {
        dataDisposable.dispose();
        resizeObserver.disconnect();
        term.dispose();
        xtermRef.current = null;
        fitAddonRef.current = null;
        searchAddonRef.current = null;
      };
    })();

    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [isOpen, supportsCanvas, activeSessionId, client]);

  const activeTab = tabs.find((tab) => tab.sessionId === activeSessionId) ?? null;

  const sendFallbackInput = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activeSessionId || !fallbackCommand.trim()) return;
    const data = `${fallbackCommand}\n`;
    setFallbackCommand("");
    await client.request({
      id: createRequestId("term-write"),
      method: "terminal.write",
      params: { sessionId: activeSessionId, data },
    });
  };

  return (
    <section
      aria-label="Terminal drawer"
      className="flex shrink-0 flex-col border-t border-[#222938] bg-[#131720]"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
          <button
            type="button"
            onClick={onToggleOpen}
            aria-expanded={isOpen}
            className="inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 font-medium text-slate-300 hover:bg-[#181d28] hover:text-white"
          >
            <TerminalIcon className="h-3.5 w-3.5 text-emerald-400" />
            <span>Terminal</span>
            {isOpen ? (
              <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
            ) : (
              <ChevronUp className="h-3.5 w-3.5 text-slate-400" />
            )}
          </button>

          {tabs.map((tab) => {
            const active = tab.sessionId === activeSessionId;
            return (
              <div
                key={tab.sessionId}
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] ${
                  active
                    ? "border-emerald-500/40 bg-[#0c0e12] text-emerald-300"
                    : "border-[#222938] bg-[#181d28]/60 text-slate-400 hover:text-slate-200"
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setActiveSessionId(tab.sessionId);
                    if (!isOpen) onToggleOpen();
                  }}
                >
                  {tab.label}
                </button>
                <button
                  type="button"
                  aria-label={`Close terminal ${tab.label}`}
                  onClick={() => void closeTab(tab.sessionId)}
                  className="text-slate-500 hover:text-slate-200"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}

          <button
            type="button"
            title="New terminal tab"
            aria-label="New terminal tab"
            disabled={!projectId}
            onClick={() => {
              if (!isOpen) onToggleOpen();
              void openNewTab();
            }}
            className="inline-flex items-center rounded border border-[#222938] p-0.5 text-slate-400 hover:border-emerald-500/50 hover:text-emerald-300 disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        <span className="shrink-0 font-mono text-[11px] text-slate-500">{worktreeLabel}</span>
      </div>

      {isOpen && (
        <div className="h-48 border-t border-[#222938] bg-[#0c0e12]">
          {supportsCanvas ? (
            <div ref={hostRef} className="q3-xterm-host h-full w-full" />
          ) : (
            <div className="flex h-full flex-col p-2.5 font-mono text-xs">
              <pre
                data-testid="terminal-fallback-output"
                className="min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap text-slate-300"
              >
                {activeTab?.outputBuffer || `Local shell (${worktreeLabel}) ready.`}
              </pre>
              <form onSubmit={sendFallbackInput} className="mt-1.5 flex items-center gap-2">
                <span className="text-emerald-400">$</span>
                <input
                  type="text"
                  value={fallbackCommand}
                  onChange={(e) => setFallbackCommand(e.target.value)}
                  placeholder="Send command to local PTY..."
                  aria-label="Terminal input"
                  className="flex-1 bg-transparent text-slate-100 placeholder:text-slate-600 focus:outline-none"
                />
              </form>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
