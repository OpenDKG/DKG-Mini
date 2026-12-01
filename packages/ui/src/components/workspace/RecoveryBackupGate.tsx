// SPDX-License-Identifier: GPL-3.0-or-later
//
// Mandatory one-time recovery backup (#219). The 12-word phrase is the account key and DKG Mini
// does not keep it, so the user must prove they saved it before going on:
//   * right after account creation (the phrase arrives in the registration response);
//   * on the first start after an upgrade, when an older build had stored the phrase: it is
//     read once, backed up the same way, and the stored copy is erased on confirmation;
//   * when a backup was left unconfirmed (app closed mid-step): confirm with the full phrase.

import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, Copy, KeyRound, Loader2 } from 'lucide-react';
import { daemonApi, type RecoveryPhraseStatus } from '../../lib/api';

/** Window event IdentityDrawer sends with a freshly created account's phrase. */
export const RECOVERY_BACKUP_EVENT = 'dkg-mini:recovery-backup';
export interface RecoveryBackupEventDetail {
  actorId: string;
  recoveryPhrase: string;
  indices: number[];
}

type Step =
  | { kind: 'idle' }
  | { kind: 'legacy-intro' }
  | { kind: 'show'; phrase: string; indices: number[] }
  | { kind: 'confirm'; phrase: string; indices: number[] }
  | { kind: 'full-phrase' }
  | { kind: 'done'; erased: boolean };

interface RecoveryBackupGateProps {
  daemonOnline: boolean;
  actorId: string;
  /** Whether the host window is currently expanded and ready to display a modal dialog. Defaults to true. */
  expanded?: boolean;
  /** Notifies parent when the recovery gate is open so hover-collapse is suppressed. */
  onOpenChange?: (open: boolean) => void;
  /** Requests the host window to expand (non-hover) when the gate needs to display while collapsed. */
  onRequestExpand?: () => void;
}

export function RecoveryBackupGate({
  daemonOnline,
  actorId,
  expanded = true,
  onOpenChange,
  onRequestExpand,
}: RecoveryBackupGateProps) {
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [status, setStatus] = useState<RecoveryPhraseStatus | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [fullPhrase, setFullPhrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const s = await daemonApi.getRecoveryStatus();
      setStatus(s);
      setStep((cur) => {
        if (cur.kind !== 'idle') return cur;
        if (s.legacyCopyOnDevice) return { kind: 'legacy-intro' };
        // Reopened before confirming: the words are gone from this window, so ask for them.
        if (s.backupPending && s.challenge) return { kind: 'confirm', phrase: '', indices: s.challenge.indices };
        if (s.backupPending) return { kind: 'full-phrase' };
        return cur;
      });
    } catch {
      // daemon offline or a paired device: nothing to show
    }
  }, []);

  useEffect(() => {
    if (daemonOnline) void refresh();
  }, [daemonOnline, actorId, refresh]);

  useEffect(() => {
    const onFresh = (e: Event) => {
      const d = (e as CustomEvent<RecoveryBackupEventDetail>).detail;
      if (d?.recoveryPhrase && d.indices?.length) {
        setAnswers({});
        setError(null);
        setStep({ kind: 'show', phrase: d.recoveryPhrase, indices: d.indices });
      }
    };
    window.addEventListener(RECOVERY_BACKUP_EVENT, onFresh);
    return () => window.removeEventListener(RECOVERY_BACKUP_EVENT, onFresh);
  }, []);

  const isOpen = step.kind !== 'idle';

  // Keep the host informed so it can suppress hover-collapse while a modal is showing.
  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  // Reset the parent's flag if the gate unmounts while open.
  useEffect(
    () => () => {
      onOpenChange?.(false);
    },
    [onOpenChange],
  );

  // The fixed inset-0 portal must not cover a collapsed pill: ask the host to expand first.
  useEffect(() => {
    if (isOpen && !expanded) onRequestExpand?.();
  }, [isOpen, expanded, onRequestExpand]);

  if (!isOpen || !expanded) return null;

  const words = step.kind === 'show' || step.kind === 'confirm' ? step.phrase.split(/\s+/) : [];

  const revealLegacy = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await daemonApi.revealLegacyRecoveryPhrase();
      setStep({ kind: 'show', phrase: r.recoveryPhrase, indices: r.challenge.indices });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read the stored phrase');
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (payload: { words: Record<string, string> } | { recoveryPhrase: string }) => {
    setBusy(true);
    setError(null);
    try {
      const r = await daemonApi.confirmRecoveryBackup(payload);
      setStep({ kind: 'done', erased: r.legacyCopyErased });
      void refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Those words do not match');
    } finally {
      setBusy(false);
    }
  };

  const copyWords = async () => {
    if (step.kind !== 'show') return;
    await navigator.clipboard?.writeText(step.phrase).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const panel = (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="recovery-backup-title"
      data-testid="recovery-backup-gate"
      className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/70 p-4"
    >
      <div className="w-full max-w-md space-y-3 rounded-2xl border border-amber-400/40 bg-[#111216] p-4 text-slate-200 shadow-2xl max-h-[calc(100vh-32px)] overflow-y-auto">
        <div className="flex items-center gap-2">
          <KeyRound size={16} className="text-amber-300" />
          <h2 id="recovery-backup-title" className="text-sm font-bold text-white">
            {step.kind === 'done' ? 'Recovery phrase backed up' : 'Back up your 12-word recovery phrase'}
          </h2>
        </div>

        {step.kind === 'legacy-intro' && (
          <>
            <p className="text-xs leading-relaxed">{status?.message}</p>
            <button
              type="button"
              disabled={busy}
              onClick={() => void revealLegacy()}
              className="w-full rounded-xl bg-amber-400 px-3 py-2 text-xs font-bold text-slate-950 disabled:opacity-50"
            >
              {busy ? <Loader2 size={12} className="mx-auto animate-spin" /> : 'Show my recovery phrase'}
            </button>
          </>
        )}

        {step.kind === 'show' && (
          <>
            <p className="text-xs leading-relaxed">
              Write these 12 words down on paper and keep them offline. They are the only way to restore this
              account on another device. DKG Sidekick will not show them again.
            </p>
            <div className="grid grid-cols-3 gap-1.5" data-testid="recovery-backup-words">
              {words.map((w, i) => (
                <div key={`${i}-${w}`} className="rounded-lg border border-white/[0.08] bg-[#17181f] px-2 py-1 font-mono text-[11px] text-white">
                  <span className="mr-1 text-[9px] text-slate-500">{i + 1}.</span>
                  {w}
                </div>
              ))}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void copyWords()}
                className="inline-flex items-center gap-1 rounded-xl bg-white/[0.08] px-3 py-2 text-[11px] font-semibold"
              >
                {copied ? <Check size={11} /> : <Copy size={11} />} {copied ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                onClick={() => setStep({ kind: 'confirm', phrase: step.phrase, indices: step.indices })}
                className="flex-1 rounded-xl bg-amber-400 px-3 py-2 text-xs font-bold text-slate-950"
              >
                I wrote them down
              </button>
            </div>
          </>
        )}

        {step.kind === 'confirm' && (
          <>
            <p className="text-xs leading-relaxed">Enter these words from your copy to confirm the backup.</p>
            {step.indices.map((pos) => (
              <label key={pos} className="flex items-center gap-2 text-xs">
                <span className="w-16 shrink-0 text-slate-400">Word {pos}</span>
                <input
                  aria-label={`Word ${pos}`}
                  autoComplete="off"
                  spellCheck={false}
                  value={answers[String(pos)] ?? ''}
                  onChange={(e) => setAnswers((a) => ({ ...a, [String(pos)]: e.target.value }))}
                  className="flex-1 rounded-lg border border-white/[0.1] bg-[#17181f] px-2 py-1 font-mono text-white"
                />
              </label>
            ))}
            <div className="flex gap-2">
              {step.phrase ? (
                <button
                  type="button"
                  onClick={() => setStep({ kind: 'show', phrase: step.phrase, indices: step.indices })}
                  className="rounded-xl bg-white/[0.08] px-3 py-2 text-[11px] font-semibold"
                >
                  Show the words again
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setStep({ kind: 'full-phrase' })}
                  className="rounded-xl bg-white/[0.08] px-3 py-2 text-[11px] font-semibold"
                >
                  Enter all 12 words
                </button>
              )}
              <button
                type="button"
                disabled={busy || step.indices.some((p) => !(answers[String(p)] ?? '').trim())}
                onClick={() => void confirm({ words: answers })}
                className="flex-1 rounded-xl bg-amber-400 px-3 py-2 text-xs font-bold text-slate-950 disabled:opacity-50"
              >
                Confirm backup
              </button>
            </div>
          </>
        )}

        {step.kind === 'full-phrase' && (
          <>
            <p className="text-xs leading-relaxed">{status?.message}</p>
            <textarea
              aria-label="Your 12-word recovery phrase"
              rows={3}
              autoComplete="off"
              spellCheck={false}
              value={fullPhrase}
              onChange={(e) => setFullPhrase(e.target.value)}
              className="w-full rounded-lg border border-white/[0.1] bg-[#17181f] px-2 py-1 font-mono text-xs text-white"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setStep({ kind: 'idle' })}
                className="rounded-xl bg-white/[0.08] px-3 py-2 text-[11px] font-semibold"
              >
                Later
              </button>
              <button
                type="button"
                disabled={busy || fullPhrase.trim().split(/\s+/).length !== 12}
                onClick={() => void confirm({ recoveryPhrase: fullPhrase })}
                className="flex-1 rounded-xl bg-amber-400 px-3 py-2 text-xs font-bold text-slate-950 disabled:opacity-50"
              >
                Confirm backup
              </button>
            </div>
          </>
        )}

        {step.kind === 'done' && (
          <>
            <p className="text-xs leading-relaxed">
              Backup confirmed.{step.erased ? ' DKG Sidekick removed the old copy from its active local database files.' : ''}
            </p>
            <button
              type="button"
              onClick={() => setStep({ kind: 'idle' })}
              className="w-full rounded-xl bg-white px-3 py-2 text-xs font-bold text-slate-950"
            >
              Done
            </button>
          </>
        )}

        {error && (
          <div className="flex items-start gap-1.5 rounded-lg bg-red-500/10 px-2 py-1.5 text-[11px] text-red-200">
            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>
    </div>
  );
  return createPortal(panel, document.body);
}
