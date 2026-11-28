// SPDX-License-Identifier: GPL-3.0-or-later
import { WORKSPACE_MODES, type UiCustomization, type WorkspaceMode } from '@dkg-mini/shared';
import { resolveModeTheme } from '../../lib/theme';

/**
 * The panel's mode colour: one pre-painted layer per mode, crossfaded by opacity. Changing
 * mode then costs a compositor blend instead of repainting gradients and shadows each frame.
 */
export function ModeGlow({
  activeMode,
  customization,
}: {
  activeMode: WorkspaceMode;
  customization: UiCustomization;
}) {
  return (
    <>
      {WORKSPACE_MODES.map((mode) => {
        const theme = resolveModeTheme(mode, customization);
        return (
          <div
            key={mode}
            aria-hidden="true"
            data-active={mode === activeMode}
            className="dkg-glow"
            style={{
              background: `radial-gradient(circle at 86% 0%, ${theme.softTintRgba}, transparent 38%)`,
            }}
          >
            {/* Top specular accent shimmer bar */}
            <div
              className="absolute top-0 right-4 left-4 h-[2px]"
              style={{
                background: `linear-gradient(90deg, transparent, ${theme.accentHex}, ${theme.secondaryHex}, transparent)`,
                boxShadow: `0 0 12px ${theme.accentHex}`,
              }}
            />
          </div>
        );
      })}
    </>
  );
}
