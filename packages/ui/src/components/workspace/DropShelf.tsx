// SPDX-License-Identifier: GPL-3.0-or-later
import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type Dispatch,
  type DragEvent,
  type SetStateAction,
} from 'react';
import { motion } from 'motion/react';
import {
  Check,
  FileImage,
  FileText,
  FolderOpen,
  Paperclip,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { StagedAttachment, UiCustomization, WorkspaceMode } from '@dkg-mini/shared';
import { daemonApi } from '../../lib/api';
import { openTauriCapturesFolder } from '../../lib/tauri';
import { resolveModeTheme, SHELF_ENTER, SHELF_EXIT } from '../../lib/theme';
import { cn } from '../../lib/cn';

export interface QueuedLocalFile {
  localId: string;
  file: File;
  exifStripped: boolean;
}

interface DropShelfProps {
  open: boolean;
  activeMode: WorkspaceMode;
  daemonOnline: boolean;
  customization: UiCustomization;
  stagedAttachments: StagedAttachment[];
  attachedIds: string[];
  /** Picked but not yet staged. Owned by the app: the composer checks it before sending (#145). */
  queue: QueuedLocalFile[];
  onQueueChange: Dispatch<SetStateAction<QueuedLocalFile[]>>;
  incomingFiles?: File[];
  onClearIncomingFiles?: () => void;
  onStagedChange: (next: StagedAttachment[]) => void;
  onToggleAttach: (id: string) => void;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function fileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function computeSha256Hex(file: File): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return `${Date.now().toString(16).padEnd(16, '0')}`;
}

async function reencodeImageViaCanvas(
  file: File,
  targetMime: string,
  nextName: string,
): Promise<File> {
  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed'));
      el.src = bitmapUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width || 1;
    canvas.height = img.naturalHeight || img.height || 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D unavailable');
    ctx.drawImage(img, 0, 0);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Canvas encode failed'))),
        targetMime,
        0.92,
      );
    });
    return new File([blob], nextName, { type: targetMime, lastModified: Date.now() });
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

export function DropShelf({
  open,
  activeMode,
  daemonOnline,
  customization,
  stagedAttachments,
  attachedIds,
  queue,
  onQueueChange: setQueue,
  incomingFiles,
  onClearIncomingFiles,
  onStagedChange,
  onToggleAttach,
  onClose,
}: DropShelfProps) {
  const [dragOver, setDragOver] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [stagingAll, setStagingAll] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const modeTheme = resolveModeTheme(activeMode, customization);

  const addFiles = (files: File[]) => {
    if (files.length === 0) return;
    setQueue((prev) => {
      const remaining = Math.max(0, 5 - prev.length);
      const added = files.slice(0, remaining).map((file, idx) => ({
        localId: `q_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
        file,
        exifStripped: false,
      }));
      if (files.length > remaining) {
        setStatusMsg('Drop Shelf caps at 5 queued files at once.');
      }
      return [...prev, ...added];
    });
  };

  useEffect(() => {
    if (incomingFiles && incomingFiles.length > 0) {
      addFiles(incomingFiles);
      onClearIncomingFiles?.();
    }
  }, [incomingFiles, onClearIncomingFiles]);

  if (!open) return null;

  const handleFilePick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    addFiles(files);
    e.target.value = '';
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    addFiles(Array.from(e.dataTransfer?.files ?? []));
  };

  const handleStripExif = async (item: QueuedLocalFile) => {
    if (!item.file.type.startsWith('image/')) return;
    setBusyId(item.localId);
    setStatusMsg(null);
    try {
      const targetMime =
        item.file.type === 'image/png' || item.file.type === 'image/webp'
          ? item.file.type
          : 'image/jpeg';
      const cleaned = await reencodeImageViaCanvas(item.file, targetMime, item.file.name);
      setQueue((prev) =>
        prev.map((q) =>
          q.localId === item.localId ? { ...q, file: cleaned, exifStripped: true } : q,
        ),
      );
      setStatusMsg(`Stripped EXIF metadata from ${item.file.name}`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'EXIF strip failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleConvertPngWebp = async (item: QueuedLocalFile) => {
    if (!item.file.type.startsWith('image/')) return;
    setBusyId(item.localId);
    setStatusMsg(null);
    try {
      const toWebp = item.file.type !== 'image/webp';
      const targetMime = toWebp ? 'image/webp' : 'image/png';
      const nextExt = toWebp ? '.webp' : '.png';
      const baseName = item.file.name.replace(/\.[^.]+$/, '');
      const nextName = `${baseName}${nextExt}`;
      const converted = await reencodeImageViaCanvas(item.file, targetMime, nextName);
      setQueue((prev) =>
        prev.map((q) =>
          q.localId === item.localId ? { ...q, file: converted, exifStripped: true } : q,
        ),
      );
      setStatusMsg(`Converted to ${nextName}`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Image conversion failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleStageToDaemon = async (itemsToStage: QueuedLocalFile[]) => {
    if (itemsToStage.length === 0) return;
    setStagingAll(true);
    setStatusMsg(null);
    try {
      const newlyStaged: StagedAttachment[] = [];
      for (const q of itemsToStage) {
        if (daemonOnline) {
          const base64Data = await fileToBase64(q.file);
          const staged = await daemonApi.uploadStaging({
            name: q.file.name,
            mimeType: q.file.type || 'application/octet-stream',
            base64Data,
            exifStripped: q.exifStripped,
          });
          newlyStaged.push(staged);
        } else {
          const sha256 = await computeSha256Hex(q.file);
          const isText =
            q.file.type.startsWith('text/') ||
            /\.(md|txt|json|csv|ts|tsx|js|rs|py)$/i.test(q.file.name);
          const extractedText = isText ? (await q.file.text()).slice(0, 1200) : undefined;
          newlyStaged.push({
            id: `local_att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            name: q.file.name,
            mimeType: q.file.type || 'application/octet-stream',
            sizeBytes: q.file.size,
            sha256,
            exifStripped: q.exifStripped,
            extractedText,
            createdAt: new Date().toISOString(),
          });
        }
      }

      const nextList = [...newlyStaged, ...stagedAttachments];
      onStagedChange(nextList);
      for (const att of newlyStaged) {
        if (!attachedIds.includes(att.id)) {
          onToggleAttach(att.id);
        }
      }
      const stagedIds = new Set(itemsToStage.map((i) => i.localId));
      setQueue((prev) => prev.filter((q) => !stagedIds.has(q.localId)));
      setStatusMsg(`Staged & attached ${newlyStaged.length} file(s).`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Staging upload failed');
    } finally {
      setStagingAll(false);
    }
  };

  const handleDeleteStaged = async (id: string) => {
    if (daemonOnline && !id.startsWith('local_att_')) {
      await daemonApi.deleteStaging(id).catch(() => {});
    }
    onStagedChange(stagedAttachments.filter((a) => a.id !== id));
    if (attachedIds.includes(id)) {
      onToggleAttach(id);
    }
  };

  const handleOpenCaptures = async () => {
    const openedPath = await openTauriCapturesFolder();
    if (!openedPath && daemonOnline) {
      const res = await daemonApi.openCaptures(true).catch(() => null);
      if (res?.path) setStatusMsg(`Opened ${res.path}`);
    } else if (openedPath) {
      setStatusMsg(`Opened ${openedPath}`);
    }
  };

  return (
    // A zero-height anchor above the composer: the shelf overlays the content over it, so
    // opening and closing is transform and opacity only, with no layout work per frame.
    <div className="relative z-30 -mt-1.5 h-0">
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0, transition: SHELF_ENTER }}
      exit={{ opacity: 0, y: 14, transition: SHELF_EXIT }}
      className="cozy-scroll absolute inset-x-0 bottom-0 max-h-[300px] overflow-y-auto rounded-2xl p-2.5 cozy-morph"
      style={{
        background: '#0c0f1c',
        border: `1px solid ${dragOver ? modeTheme.accentHex : `${modeTheme.accentHex}45`}`,
        boxShadow: dragOver ? `0 0 18px ${modeTheme.glowRgba}` : 'none',
      }}
    >
      <div className="flex items-center justify-between gap-2 pb-2">
        <div className="flex items-center gap-1.5">
          <Paperclip size={12} style={{ color: modeTheme.accentHex }} />
          <span
            className="font-mono-axiom text-[10px] font-bold uppercase tracking-[0.14em]"
            style={{ color: modeTheme.accentHex }}
          >
            Drop Shelf · Stage & Strip EXIF
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void handleOpenCaptures()}
            title="Open Captures Folder"
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[var(--surface-chip)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <FolderOpen size={11} />
            <span>Captures</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Drop zone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
        onClick={() => inputRef.current?.click()}
        className={cn(
          'flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-dashed px-3 py-2 text-xs transition',
          dragOver ? 'bg-white/5' : 'hover:bg-white/[0.03]',
        )}
        style={{
          borderColor: dragOver ? modeTheme.accentHex : 'var(--border-subtle)',
        }}
      >
        <div className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
          <Upload size={13} style={{ color: modeTheme.accentHex }} />
          <span>Drop 1–5 files here or click to pick (images, logs, docs)</span>
        </div>
        <input
          ref={inputRef}
          type="file"
          multiple
          onChange={handleFilePick}
          className="hidden"
        />
      </div>

      {/* Queued local files (EXIF strip / PNG<->WebP / Stage) */}
      {queue.length > 0 && (
        <div className="mt-2 space-y-1.5">
          {queue.map((q) => {
            const isImg = q.file.type.startsWith('image/');
            const isBusy = busyId === q.localId;
            return (
              <div
                key={q.localId}
                className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl bg-[var(--surface-card)] px-2.5 py-1.5"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  {isImg ? (
                    <FileImage size={13} style={{ color: modeTheme.accentHex }} />
                  ) : (
                    <FileText size={13} style={{ color: modeTheme.accentHex }} />
                  )}
                  <span className="truncate text-[11px] font-medium text-[var(--text-primary)]">
                    {q.file.name}
                  </span>
                  <span className="font-mono-axiom shrink-0 text-[9px] text-[var(--text-muted)]">
                    {formatBytes(q.file.size)}
                  </span>
                  {q.exifStripped && (
                    <span className="font-mono-axiom inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1 py-0.5 text-[9px] text-emerald-400">
                      <ShieldCheck size={9} />
                      <span>EXIF Clean</span>
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1">
                  {isImg && (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleStripExif(q)}
                        className="cursor-pointer rounded-lg bg-[var(--surface-chip)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
                      >
                        Strip EXIF
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleConvertPngWebp(q)}
                        className="inline-flex cursor-pointer items-center gap-0.5 rounded-lg bg-[var(--surface-chip)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
                      >
                        <RefreshCw size={9} />
                        <span>{q.file.type === 'image/webp' ? '→ PNG' : '→ WebP'}</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => setQueue((prev) => prev.filter((item) => item.localId !== q.localId))}
                    className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] hover:text-rose-400"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>
            );
          })}

          <div className="flex justify-end">
            <button
              type="button"
              disabled={stagingAll}
              onClick={() => void handleStageToDaemon(queue)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1 text-[11px] font-bold text-slate-950 transition disabled:opacity-50"
              style={{
                background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
              }}
            >
              <Upload size={11} />
              <span>{stagingAll ? 'Staging…' : `Stage ${queue.length} to Daemon`}</span>
            </button>
          </div>
        </div>
      )}

      {/* Already staged files available to attach */}
      {stagedAttachments.length > 0 && (
        <div className="mt-2 border-t border-[var(--border-subtle)] pt-2">
          <div className="font-mono-axiom mb-1 text-[9px] uppercase tracking-wider text-[var(--text-muted)]">
            Staged Files (click to attach to next send)
          </div>
          <div className="flex flex-wrap gap-1.5">
            {stagedAttachments.slice(0, 8).map((att) => {
              const attached = attachedIds.includes(att.id);
              return (
                <div
                  key={att.id}
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px]"
                  style={{
                    background: attached ? modeTheme.softTintRgba : 'var(--surface-chip)',
                    border: `1px solid ${attached ? modeTheme.accentHex : 'var(--border-subtle)'}`,
                    color: attached ? modeTheme.accentHex : 'var(--text-secondary)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => onToggleAttach(att.id)}
                    className="inline-flex cursor-pointer items-center gap-1 font-medium"
                  >
                    {attached ? <Check size={10} /> : <Paperclip size={10} />}
                    <span className="max-w-[110px] truncate">{att.name}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteStaged(att.id)}
                    className="cursor-pointer opacity-60 hover:text-rose-400 hover:opacity-100"
                    title="Delete staged file"
                  >
                    <X size={10} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {statusMsg && (
        <p className="font-mono-axiom mt-1.5 text-[10px] text-[var(--text-muted)]">
          {statusMsg}
        </p>
      )}
    </motion.div>
    </div>
  );
}
