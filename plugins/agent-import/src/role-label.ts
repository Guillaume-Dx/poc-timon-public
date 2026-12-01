/** The name a person reads for a task role, shared by the team assistant and the export dialog. */
import * as ui from '@timon/ui';
import messages from './messages.json';

const t = ui.createTranslator(messages);

const TASK_ROLES = ['code', 'review', 'merge', 'research', 'doc', 'chore'] as const;

/** "Coder" for `code`; a role this version does not know is shown as written. */
export function roleLabel(role: string): string {
  return (TASK_ROLES as readonly string[]).includes(role) ? t(`team.role.${role}`) : role;
}
