// SPDX-License-Identifier: GPL-3.0-or-later
import type { WorkspaceMode } from '@dkg-mini/shared';
import { NoteIcon } from './NoteIcon';
import { StickyIcon } from './StickyIcon';
import { ReminderIcon } from './ReminderIcon';
import { PlanIcon } from './PlanIcon';
import { MailIcon } from './MailIcon';
import { GroupIcon } from './GroupIcon';
import { HandoffIcon } from './HandoffIcon';

export { NoteIcon, StickyIcon, ReminderIcon, PlanIcon, MailIcon, GroupIcon, HandoffIcon };

export interface AnimatedIconProps {
  active?: boolean;
  hovered?: boolean;
  running?: boolean;
  color?: string;
  size?: number;
}

export const MODE_ICON_MAP: Record<
  WorkspaceMode,
  React.ComponentType<AnimatedIconProps>
> = {
  note: NoteIcon,
  sticky: StickyIcon,
  reminder: ReminderIcon,
  plan: PlanIcon,
  message: MailIcon,
  group: GroupIcon,
  handoff: HandoffIcon,
};
