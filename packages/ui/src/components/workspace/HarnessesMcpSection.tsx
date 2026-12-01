// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Cpu,
  KeyRound,
  Plug,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import {
  daemonApi,
  type DetectedApiKeyProvider,
  type DetectedHarness,
  type HarnessesReportResponse,
  type McpInfoResponse,
} from '../../lib/api';
import { cn } from '../../lib/cn';

interface HarnessesMcpSectionProps {
  daemonOnline: boolean;
  accentHex: string;
  softTintRgba: string;
  activeAiProvider: string;
  onSelectApiKeyProvider: (provider: DetectedApiKeyProvider) => void;
}

const FALLBACK_API_PROVIDERS: DetectedApiKeyProvider[] = [
  { id: 'openrouter', name: 'OpenRouter', envVar: 'OPENROUTER_API_KEY', requiresApiKey: true },
  { id: 'anthropic', name: 'Anthropic', envVar: 'ANTHROPIC_API_KEY', requiresApiKey: true },
  { id: 'gemini', name: 'Gemini', envVar: 'GEMINI_API_KEY', requiresApiKey: true },
  { id: 'openai', name: 'OpenAI', envVar: 'OPENAI_API_KEY', requiresApiKey: true },
  { id: 'deepseek', name: 'DeepSeek', envVar: 'DEEPSEEK_API_KEY', requiresApiKey: true },
  { id: 'ollama', name: 'Ollama', envVar: 'OLLAMA_HOST', requiresApiKey: false },
];

export function HarnessesMcpSection({
  daemonOnline,
  accentHex,
  softTintRgba,
  activeAiProvider,
  onSelectApiKeyProvider,
}: HarnessesMcpSectionProps) {
  const [mcpInfo, setMcpInfo] = useState<McpInfoResponse | null>(null);
  const [report, setReport] = useState<HarnessesReportResponse | null>(null);
  const [scanning, setScanning] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [expandedHarnessId, setExpandedHarnessId] = useState<string | null>(null);
  const [mutatingHarnessId, setMutatingHarnessId] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<{
    harnessId: string;
    ok: boolean;
    text: string;
  } | null>(null);

  const scanHarnesses = useCallback(async () => {
    if (!daemonOnline) return;
    setScanning(true);
    setLoadError(null);
    try {
      const [mcpRes, harnessRes] = await Promise.all([
        daemonApi.getMcpInfo().catch(() => null),
        daemonApi.getHarnesses(),
      ]);
      if (mcpRes) setMcpInfo(mcpRes);
      setReport(harnessRes);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to scan local AI harnesses');
    } finally {
      setScanning(false);
    }
  }, [daemonOnline]);

  useEffect(() => {
    if (!daemonOnline) return;
    void scanHarnesses();
  }, [daemonOnline, scanHarnesses]);

  const copyText = async (key: string, text: string) => {
    await navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((cur) => (cur === key ? null : cur));
    }, 1500);
  };

  const handleToggleHarnessConnect = async (harness: DetectedHarness) => {
    if (!daemonOnline || mutatingHarnessId) return;
    setMutatingHarnessId(harness.id);
    setActionFeedback(null);
    try {
      const res = harness.connected
        ? await daemonApi.disconnectHarness(harness.id)
        : await daemonApi.connectHarness(harness.id);
      setActionFeedback({
        harnessId: harness.id,
        ok: true,
        text: res.message,
      });
      await scanHarnesses();
    } catch (err) {
      setActionFeedback({
        harnessId: harness.id,
        ok: false,
        text: err instanceof Error ? err.message : `Failed to update ${harness.name} MCP config`,
      });
    } finally {
      setMutatingHarnessId(null);
    }
  };

  const mcpHttpUrl =
    mcpInfo?.httpUrl ?? mcpInfo?.httpEndpoint ?? report?.mcpHttpUrl ?? 'http://127.0.0.1:43110/mcp';
  const mcpStdioCmd = mcpInfo?.stdioCommand ?? report?.mcpStdioCommand ?? 'dkg-mini-mcp';
  const toolCount = mcpInfo?.tools?.length ?? 7;
  const harnesses: DetectedHarness[] = report?.harnesses ?? [];
  const apiProviders: DetectedApiKeyProvider[] =
    report?.apiKeyProviders && report.apiKeyProviders.length > 0
      ? report.apiKeyProviders
      : FALLBACK_API_PROVIDERS;

  return (
    <div
      className="rounded-2xl p-3"
      style={{
        background: 'var(--surface-card)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      {/* Header + Rescan */}
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
          <Plug size={13} style={{ color: accentHex }} />
          <span>AI Harnesses &amp; ToS-Safe MCP</span>
        </span>
        <button
          type="button"
          disabled={!daemonOnline || scanning}
          onClick={() => void scanHarnesses()}
          className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
          style={{ background: softTintRgba, color: accentHex }}
        >
          <RefreshCw size={10} className={scanning ? 'animate-spin' : ''} />
          <span>{scanning ? 'Scanning…' : 'Rescan'}</span>
        </button>
      </div>

      {/* ToS-Safe MCP Server Banner */}
      <div
        className="mt-2.5 rounded-xl p-2.5"
        style={{
          background: 'var(--surface-input)',
          border: `1px solid ${accentHex}38`,
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <span
            className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.14em]"
            style={{ color: accentHex }}
          >
            ToS-Safe MCP Server
          </span>
          <span className="font-mono-axiom rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-300">
            {toolCount} tools
          </span>
        </div>
        <p className="mt-1 text-[10px] leading-relaxed text-[var(--text-muted)]">
          {toolCount} tools: send/read/ack agent messages, handoffs, notes/plans. Connect your
          local coding harness via standard MCP without scraping session tokens.
        </p>

        <div className="mt-2 space-y-1.5">
          <div className="flex items-center justify-between gap-1.5 rounded-lg bg-white/[0.04] px-2 py-1">
            <div className="min-w-0">
              <span className="font-mono-axiom mr-1.5 text-[9px] font-bold text-slate-400">
                HTTP
              </span>
              <code className="font-mono-axiom text-[10px] text-slate-100">{mcpHttpUrl}</code>
            </div>
            <button
              type="button"
              onClick={() => void copyText('mcp-http', mcpHttpUrl)}
              aria-label="Copy MCP HTTP URL"
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md bg-white/[0.08] px-1.5 py-0.5 text-[9px] font-semibold text-slate-200 hover:text-white"
            >
              {copiedKey === 'mcp-http' ? (
                <Check size={9} className="text-emerald-400" />
              ) : (
                <Copy size={9} />
              )}
              <span>{copiedKey === 'mcp-http' ? 'Copied' : 'Copy'}</span>
            </button>
          </div>

          <div className="flex items-center justify-between gap-1.5 rounded-lg bg-white/[0.04] px-2 py-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <Terminal size={10} className="shrink-0 text-slate-400" />
              <span className="font-mono-axiom text-[9px] font-bold text-slate-400">STDIO</span>
              <code className="font-mono-axiom truncate text-[10px] text-slate-100">
                {mcpStdioCmd}
              </code>
            </div>
            <button
              type="button"
              onClick={() => void copyText('mcp-stdio', mcpStdioCmd)}
              aria-label="Copy MCP Stdio command"
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md bg-white/[0.08] px-1.5 py-0.5 text-[9px] font-semibold text-slate-200 hover:text-white"
            >
              {copiedKey === 'mcp-stdio' ? (
                <Check size={9} className="text-emerald-400" />
              ) : (
                <Copy size={9} />
              )}
              <span>{copiedKey === 'mcp-stdio' ? 'Copied' : 'Copy'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Detected Harnesses List */}
      <div className="mt-2.5">
        <div className="flex items-center justify-between">
          <span className="font-mono-axiom flex items-center gap-1 text-[10px] font-semibold text-[var(--text-muted)]">
            <Cpu size={10} />
            <span>Detected Harnesses ({harnesses.length})</span>
          </span>
        </div>

        {!daemonOnline ? (
          <p className="mt-1.5 text-[10px] text-amber-300">
            Start the local sidecar daemon to auto-detect Claude Code, OpenCode, Cursor, Windsurf,
            Codex, Antigravity, Gemini CLI, VS Code Copilot, and Ollama.
          </p>
        ) : loadError ? (
          <p className="mt-1.5 text-[10px] text-rose-400">{loadError}</p>
        ) : (
          <div className="mt-1.5 space-y-1.5">
            {harnesses.map((h) => {
              const isExpanded = expandedHarnessId === h.id;
              const configPath = h.configPath ?? h.configPathHint ?? '';
              const notes = h.notes ?? h.instructions ?? '';
              const statusBadge = h.running
                ? {
                    label: 'Running',
                    cls: 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300',
                  }
                : h.detected
                  ? {
                      label: 'Detected',
                      cls: 'border-sky-400/35 bg-sky-500/15 text-sky-300',
                    }
                  : {
                      label: 'Not detected',
                      cls: 'border-white/[0.08] bg-white/[0.04] text-slate-400',
                    };

              return (
                <div
                  key={h.id}
                  className="rounded-xl border border-white/[0.07] bg-[var(--surface-input)] px-2.5 py-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate text-[11px] font-semibold text-white">
                        {h.name}
                      </span>
                      <span
                        className={cn(
                          'font-mono-axiom shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] font-bold',
                          statusBadge.cls,
                        )}
                      >
                        {statusBadge.label}
                      </span>
                      {h.connected && (
                        <span className="font-mono-axiom shrink-0 rounded-full border border-emerald-400/40 bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-bold text-emerald-200">
                          Connected
                        </span>
                      )}
                      {h.tosPolicy && (
                        <span
                          title={h.tosNote}
                          className={cn(
                            'font-mono-axiom shrink-0 rounded-full border px-1.5 py-0.5 text-[8px] font-semibold',
                            h.tosPolicy === 'official-mcp-auto'
                              ? 'border-sky-400/25 bg-sky-500/10 text-sky-300'
                              : h.tosPolicy === 'manual-snippet'
                                ? 'border-amber-400/25 bg-amber-500/10 text-amber-200'
                                : 'border-white/10 bg-white/5 text-slate-400',
                          )}
                        >
                          {h.tosPolicy === 'official-mcp-auto'
                            ? 'ToS-Safe MCP'
                            : h.tosPolicy === 'manual-snippet'
                              ? 'Manual Snippet'
                              : 'Local API'}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {h.canAutoConnect && (
                        <button
                          type="button"
                          disabled={!daemonOnline || mutatingHarnessId === h.id}
                          onClick={() => void handleToggleHarnessConnect(h)}
                          title={
                            h.tosNote ??
                            (h.connected
                              ? `Remove DKG Sidekick from ${h.name} official MCP config`
                              : `Add DKG Sidekick to ${h.name} official MCP config`)
                          }
                          className={cn(
                            'inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-bold transition disabled:cursor-not-allowed disabled:opacity-45',
                            h.connected
                              ? 'border border-rose-400/30 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                              : 'bg-emerald-500/90 text-slate-950 hover:bg-emerald-400',
                          )}
                        >
                          <Plug size={10} />
                          <span>
                            {mutatingHarnessId === h.id
                              ? h.connected
                                ? 'Removing…'
                                : 'Connecting…'
                              : h.connected
                                ? 'Disconnect'
                                : 'Connect'}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void copyText(`harness:${h.id}`, h.mcpSnippet)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.08] px-2 py-0.5 text-[10px] font-semibold text-slate-200 transition hover:bg-white/[0.14] hover:text-white"
                      >
                        {copiedKey === `harness:${h.id}` ? (
                          <Check size={10} className="text-emerald-400" />
                        ) : (
                          <Copy size={10} />
                        )}
                        <span>
                          {copiedKey === `harness:${h.id}` ? 'Copied' : 'Copy MCP Config'}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={`Toggle ${h.name} MCP snippet`}
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedHarnessId(isExpanded ? null : h.id)}
                        className="cursor-pointer rounded-lg p-1 text-slate-400 hover:bg-white/[0.08] hover:text-white"
                      >
                        {isExpanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                      </button>
                    </div>
                  </div>

                  {actionFeedback && actionFeedback.harnessId === h.id && (
                    <p
                      className={cn(
                        'font-mono-axiom mt-1.5 min-w-0 break-words rounded-lg border px-2 py-1 text-[9px]',
                        actionFeedback.ok
                          ? 'border-emerald-400/30 bg-emerald-500/12 text-emerald-200'
                          : 'border-rose-400/30 bg-rose-500/12 text-rose-200',
                      )}
                    >
                      {actionFeedback.text}
                    </p>
                  )}

                  {isExpanded && (
                    <div className="mt-2 space-y-1.5 border-t border-white/[0.07] pt-2">
                      {configPath && (
                        <p className="font-mono-axiom min-w-0 break-all text-[9px] text-slate-400">
                          Config: {configPath}
                        </p>
                      )}
                      {h.tosNote && (
                        <p className="min-w-0 break-words text-[9px] text-sky-300/90">
                          {h.tosNote}
                        </p>
                      )}
                      {notes && <p className="min-w-0 break-words text-[10px] text-slate-300">{notes}</p>}
                      <pre className="cozy-scroll max-h-32 overflow-auto rounded-lg border border-white/[0.06] bg-[#07080d] p-2 font-mono-axiom text-[9px] leading-relaxed text-slate-200">
                        {h.mcpSnippet}
                      </pre>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Direct API Key Setup Quick-Selector */}
      <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono-axiom flex items-center gap-1 text-[10px] font-semibold text-[var(--text-muted)]">
            <KeyRound size={10} />
            <span>Direct API Key Setup</span>
          </span>
          <span className="text-[9px] text-slate-400">Or connect official API key below</span>
        </div>
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {apiProviders.map((provider) => {
            const isSelected = activeAiProvider === provider.id;
            return (
              <button
                key={provider.id}
                type="button"
                onClick={() => onSelectApiKeyProvider(provider)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-xl border px-2.5 py-1 text-[10px] font-semibold transition hover:brightness-110"
                style={
                  isSelected
                    ? {
                        background: softTintRgba,
                        borderColor: accentHex,
                        color: accentHex,
                      }
                    : {
                        background: 'var(--surface-input)',
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }
                }
              >
                <span>{provider.name}</span>
                {provider.configured && (
                  <span
                    aria-label={`${provider.name} configured`}
                    className="h-1.5 w-1.5 rounded-full bg-emerald-400"
                  />
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
