// SPDX-License-Identifier: GPL-3.0-or-later
import { createContext, useContext } from 'react';
import type { UiCustomization, WorkspaceMode } from '@dkg-mini/shared';
import { DEFAULT_UI_CUSTOMIZATION, resolveModeTheme } from './theme';

export const UiCustomizationContext = createContext<UiCustomization>(DEFAULT_UI_CUSTOMIZATION);

export function useResolvedModeTheme(
  mode: WorkspaceMode,
  override?: UiCustomization,
): ReturnType<typeof resolveModeTheme> {
  const ctxCustomization = useContext(UiCustomizationContext);
  return resolveModeTheme(mode, override ?? ctxCustomization);
}
