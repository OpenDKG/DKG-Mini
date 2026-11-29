// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { Check, Copy, Delete, X } from 'lucide-react';
import { SPRING_COZY } from '../../lib/theme';
import { cn } from '../../lib/cn';

interface MiniCalculatorProps {
  open: boolean;
  anchorEl: HTMLButtonElement | null;
  accentHex: string;
  softTintRgba: string;
  glowRgba: string;
  onClose: () => void;
}

type Op = '+' | '-' | '×' | '÷';

function roundFloat(n: number): number {
  if (!Number.isFinite(n)) return n;
  return Number(n.toPrecision(12));
}

function formatNum(n: number): string {
  if (!Number.isFinite(n)) return 'Error';
  const rounded = roundFloat(n);
  const str = String(rounded);
  return str.length > 14 ? rounded.toExponential(6) : str;
}

function applyOp(left: number, op: Op, right: number): number {
  switch (op) {
    case '+':
      return roundFloat(left + right);
    case '-':
      return roundFloat(left - right);
    case '×':
      return roundFloat(left * right);
    case '÷':
      return right === 0 ? NaN : roundFloat(left / right);
  }
}

export function MiniCalculator({
  open,
  anchorEl,
  accentHex,
  softTintRgba,
  glowRgba,
  onClose,
}: MiniCalculatorProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 120, left: 48 });

  const [display, setDisplay] = useState('0');
  const [storedValue, setStoredValue] = useState<number | null>(null);
  const [pendingOp, setPendingOp] = useState<Op | null>(null);
  const [resetOnNextDigit, setResetOnNextDigit] = useState(false);
  const [expression, setExpression] = useState('');
  const [copied, setCopied] = useState(false);

  useLayoutEffect(() => {
    if (!open || !anchorEl || typeof window === 'undefined') return;
    const rect = anchorEl.getBoundingClientRect();
    const width = 224;
    const height = 296;
    const left = Math.max(8, Math.min(rect.right + 8, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(rect.top - 96, window.innerHeight - height - 8));
    setCoords({ top, left });
  }, [open, anchorEl]);

  useEffect(() => {
    if (!open) return;
    // Focus popover container so immediate keyboard entry works without clicking inside
    popoverRef.current?.focus({ preventScroll: true });

    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target) || anchorEl?.contains(target)) return;
      onClose();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open, anchorEl, onClose]);

  const inputDigit = useCallback(
    (digit: string) => {
      setDisplay((prev) => {
        if (prev === 'Error' || resetOnNextDigit) {
          setResetOnNextDigit(false);
          return digit === '.' ? '0.' : digit;
        }
        if (digit === '.') {
          return prev.includes('.') ? prev : `${prev}.`;
        }
        if (prev === '0') return digit;
        if (prev.length >= 14) return prev;
        return `${prev}${digit}`;
      });
    },
    [resetOnNextDigit],
  );

  const clearAll = useCallback(() => {
    setDisplay('0');
    setStoredValue(null);
    setPendingOp(null);
    setResetOnNextDigit(false);
    setExpression('');
  }, []);

  const backspace = useCallback(() => {
    setDisplay((prev) => {
      if (prev === 'Error' || resetOnNextDigit) {
        setResetOnNextDigit(false);
        return '0';
      }
      if (prev.length <= 1 || (prev.length === 2 && prev.startsWith('-'))) {
        return '0';
      }
      return prev.slice(0, -1);
    });
  }, [resetOnNextDigit]);

  const toggleSign = useCallback(() => {
    setDisplay((prev) => {
      if (prev === 'Error' || prev === '0') return prev;
      return prev.startsWith('-') ? prev.slice(1) : `-${prev}`;
    });
  }, []);

  const applyPercent = useCallback(() => {
    const current = Number.parseFloat(display);
    if (!Number.isFinite(current)) return;
    const next =
      storedValue !== null && (pendingOp === '+' || pendingOp === '-')
        ? roundFloat((storedValue * current) / 100)
        : roundFloat(current / 100);
    setDisplay(formatNum(next));
  }, [display, storedValue, pendingOp]);

  const chooseOp = useCallback(
    (nextOp: Op) => {
      const current = Number.parseFloat(display);
      if (!Number.isFinite(current)) {
        clearAll();
        return;
      }
      if (storedValue !== null && pendingOp && !resetOnNextDigit) {
        const result = applyOp(storedValue, pendingOp, current);
        const formatted = formatNum(result);
        setDisplay(formatted);
        setStoredValue(Number.isFinite(result) ? result : null);
        setExpression(`${formatted} ${nextOp}`);
      } else {
        setStoredValue(current);
        setExpression(`${formatNum(current)} ${nextOp}`);
      }
      setPendingOp(nextOp);
      setResetOnNextDigit(true);
    },
    [clearAll, display, pendingOp, resetOnNextDigit, storedValue],
  );

  const evaluate = useCallback(() => {
    const current = Number.parseFloat(display);
    if (!Number.isFinite(current) || storedValue === null || !pendingOp) {
      setResetOnNextDigit(true);
      return;
    }
    const result = applyOp(storedValue, pendingOp, current);
    setExpression(`${formatNum(storedValue)} ${pendingOp} ${formatNum(current)} =`);
    setDisplay(formatNum(result));
    setStoredValue(null);
    setPendingOp(null);
    setResetOnNextDigit(true);
  }, [display, pendingOp, storedValue]);

  const handleCopyResult = useCallback(async () => {
    if (display === 'Error') return;
    await navigator.clipboard?.writeText(display).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  }, [display]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      const active = document.activeElement;
      const typingElsewhere =
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLElement && active.isContentEditable);
      if (typingElsewhere && !popoverRef.current?.contains(active)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key >= '0' && e.key <= '9') {
        e.preventDefault();
        inputDigit(e.key);
      } else if (e.key === '.') {
        e.preventDefault();
        inputDigit('.');
      } else if (e.key === '+') {
        e.preventDefault();
        chooseOp('+');
      } else if (e.key === '-') {
        e.preventDefault();
        chooseOp('-');
      } else if (e.key === '*') {
        e.preventDefault();
        chooseOp('×');
      } else if (e.key === '/') {
        e.preventDefault();
        chooseOp('÷');
      } else if (e.key === '%') {
        e.preventDefault();
        applyPercent();
      } else if (e.key === 'Enter' || e.key === '=') {
        e.preventDefault();
        evaluate();
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        backspace();
      } else if (e.key.toLowerCase() === 'c' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        clearAll();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, inputDigit, chooseOp, applyPercent, evaluate, backspace, clearAll]);

  if (typeof document === 'undefined') return null;

  const buttons: Array<{
    label: string;
    ariaLabel: string;
    tone: 'fn' | 'op' | 'num' | 'eq';
    onClick: () => void;
  }> = [
    { label: 'C', ariaLabel: 'Clear', tone: 'fn', onClick: clearAll },
    { label: '±', ariaLabel: 'Toggle sign', tone: 'fn', onClick: toggleSign },
    { label: '%', ariaLabel: 'Percent', tone: 'fn', onClick: applyPercent },
    { label: '÷', ariaLabel: 'Divide', tone: 'op', onClick: () => chooseOp('÷') },
    { label: '7', ariaLabel: '7', tone: 'num', onClick: () => inputDigit('7') },
    { label: '8', ariaLabel: '8', tone: 'num', onClick: () => inputDigit('8') },
    { label: '9', ariaLabel: '9', tone: 'num', onClick: () => inputDigit('9') },
    { label: '×', ariaLabel: 'Multiply', tone: 'op', onClick: () => chooseOp('×') },
    { label: '4', ariaLabel: '4', tone: 'num', onClick: () => inputDigit('4') },
    { label: '5', ariaLabel: '5', tone: 'num', onClick: () => inputDigit('5') },
    { label: '6', ariaLabel: '6', tone: 'num', onClick: () => inputDigit('6') },
    { label: '-', ariaLabel: 'Subtract', tone: 'op', onClick: () => chooseOp('-') },
    { label: '1', ariaLabel: '1', tone: 'num', onClick: () => inputDigit('1') },
    { label: '2', ariaLabel: '2', tone: 'num', onClick: () => inputDigit('2') },
    { label: '3', ariaLabel: '3', tone: 'num', onClick: () => inputDigit('3') },
    { label: '+', ariaLabel: 'Add', tone: 'op', onClick: () => chooseOp('+') },
    { label: '0', ariaLabel: '0', tone: 'num', onClick: () => inputDigit('0') },
    { label: '.', ariaLabel: 'Decimal point', tone: 'num', onClick: () => inputDigit('.') },
    { label: '⌫', ariaLabel: 'Backspace', tone: 'fn', onClick: backspace },
    { label: '=', ariaLabel: 'Equals', tone: 'eq', onClick: evaluate },
  ];

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          ref={popoverRef}
          tabIndex={-1}
          role="dialog"
          aria-label="Mini Calculator"
          initial={{ opacity: 0, x: -6, scale: 0.96 }}
          animate={{ opacity: 1, x: 0, scale: 1 }}
          exit={{ opacity: 0, x: -6, scale: 0.96 }}
          transition={SPRING_COZY}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-[9999] w-[224px] rounded-2xl p-2.5 shadow-2xl backdrop-blur-2xl focus:outline-none"
          style={{
            top: coords.top,
            left: coords.left,
            background: 'rgba(13, 15, 22, 0.97)',
            border: `1px solid ${accentHex}55`,
            boxShadow: `0 22px 48px -12px rgba(0,0,0,0.92), 0 0 24px -6px ${glowRgba}`,
          }}
        >
          <div className="flex items-center justify-between px-0.5 pb-1.5">
            <span
              className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.16em]"
              style={{ color: accentHex }}
            >
              Mini Calc
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void handleCopyResult()}
                aria-label="Copy calculator result"
                title="Copy result"
                className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] font-semibold text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
              >
                {copied ? <Check size={9} className="text-emerald-400" /> : <Copy size={9} />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close mini calculator"
                className="cursor-pointer rounded-md p-0.5 text-slate-400 hover:bg-white/[0.08] hover:text-white"
              >
                <X size={11} />
              </button>
            </div>
          </div>

          <div
            className="mb-2 rounded-xl px-2.5 py-2 text-right"
            style={{
              background: '#090b10',
              border: '1px solid rgba(255, 255, 255, 0.07)',
            }}
          >
            <p className="font-mono-axiom min-h-[14px] truncate text-[10px] text-slate-400">
              {expression || '\u00A0'}
            </p>
            <p
              aria-live="polite"
              className="font-mono-axiom truncate text-lg font-bold tracking-tight text-white"
            >
              {display}
            </p>
          </div>

          <div className="grid grid-cols-4 gap-1.5">
            {buttons.map((btn) => {
              const isActiveOp = btn.tone === 'op' && pendingOp === btn.label && resetOnNextDigit;
              return (
                <button
                  key={btn.label}
                  type="button"
                  aria-label={btn.ariaLabel}
                  onClick={btn.onClick}
                  className={cn(
                    'font-mono-axiom flex h-9 cursor-pointer items-center justify-center rounded-xl text-xs font-bold transition active:scale-95',
                    btn.tone === 'num' &&
                      'border border-white/[0.06] bg-white/[0.05] text-slate-100 hover:bg-white/[0.12]',
                    btn.tone === 'fn' &&
                      'border border-white/[0.06] bg-white/[0.09] text-slate-300 hover:bg-white/[0.16] hover:text-white',
                    btn.tone === 'op' &&
                      'border border-white/[0.08] text-white hover:brightness-110',
                    btn.tone === 'eq' && 'text-slate-950 shadow-sm hover:brightness-110',
                  )}
                  style={
                    btn.tone === 'eq'
                      ? { backgroundColor: accentHex }
                      : btn.tone === 'op'
                        ? {
                            background: isActiveOp ? accentHex : softTintRgba,
                            color: isActiveOp ? '#020617' : accentHex,
                            borderColor: `${accentHex}45`,
                          }
                        : undefined
                  }
                >
                  {btn.label === '⌫' ? <Delete size={13} /> : btn.label}
                </button>
              );
            })}
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
