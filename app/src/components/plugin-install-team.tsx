'use client';

/**
 * The Team section of the install sheet: one row per agent the pack's document
 * will create, with what it brings (skills; MCP servers and routines, which
 * start off), then the secrets to provide and how the agents start. Read from
 * the preview, before anything is installed: nothing is created until the
 * agent import's assistant, after the install.
 */
import { Clock, KeyRound, Plug, Sparkles, UserCheck, Workflow } from 'lucide-react';
import { TeamAvatars } from '@/components/team-avatars';
import type { TeamPreview } from '@/lib/plugin-install';
import { t } from '@/lib/i18n';

export function PluginInstallTeam({ team }: { team: TeamPreview }): React.ReactElement {
  return (
    <section className="space-y-2" data-testid="install-team">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="m-0 text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
          {t('pluginsPage.team.section', { count: team.agents.length })}
        </h3>
        <span className="text-[11px] text-muted-foreground">{t('pluginsPage.team.nothingYet')}</span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {team.agents.map((agent, index) => (
          <li key={`${agent.displayName}-${index}`} className="flex items-start gap-3 rounded-md bg-muted/40 px-3 py-2">
            <div className="pt-0.5"><TeamAvatars names={[agent.displayName]} size="sm" /></div>
            <div className="min-w-0 flex-1">
              <p className="m-0 truncate text-[13px]">
                <span className="font-medium">{agent.displayName}</span>
                {(agent.role ?? agent.title) && <span className="ml-1.5 text-[11px] text-muted-foreground">{agent.role ?? agent.title}</span>}
              </p>
              <div className="mt-1 flex flex-wrap gap-1 text-[11px] text-muted-foreground">
                <Chips icon={<Sparkles className="size-3" aria-hidden />} names={agent.skillNames} count={agent.skills} countKey="pluginsPage.team.skills" />
                <Chips icon={<Plug className="size-3" aria-hidden />} names={agent.mcpServerNames} count={agent.mcpServers} countKey="pluginsPage.team.mcpServers" off />
                <Chips icon={<Clock className="size-3" aria-hidden />} names={agent.routineNames} count={agent.routines} countKey="pluginsPage.team.routines" off />
              </div>
            </div>
          </li>
        ))}
      </ul>
      <dl className="m-0 space-y-2 pt-1 text-[12px]">
        {team.secretNames.length > 0 && (
          <div className="flex items-baseline gap-1.5">
            <dt className="m-0 w-24 shrink-0 text-muted-foreground">{t('pluginsPage.team.toProvide')}</dt>
            <dd className="m-0 flex min-w-0 flex-1 flex-wrap items-baseline gap-1">
              {team.secretNames.map((name) => (
                <span key={name} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                  <KeyRound className="size-3" aria-hidden />
                  {name}
                </span>
              ))}
              <span className="text-muted-foreground/70">{t('pluginsPage.team.toProvideHint')}</span>
            </dd>
          </div>
        )}
        {(team.roles?.length ?? 0) > 0 && (
          <div className="flex items-baseline gap-1.5">
            <dt className="m-0 w-24 shrink-0 text-muted-foreground">{t('pluginsPage.team.roles')}</dt>
            <dd className="m-0 flex min-w-0 flex-1 flex-wrap items-baseline gap-1 text-[11px] text-muted-foreground">
              {team.roles!.map(({ role, agent }) => (
                <Chip key={role} icon={<UserCheck className="size-3" aria-hidden />}>{t('pluginsPage.team.roleHeldBy', { role: roleLabel(role), agent })}</Chip>
              ))}
              <span className="text-muted-foreground/70">{t('pluginsPage.team.rolesHint')}</span>
            </dd>
          </div>
        )}
        {(team.pipelines?.length ?? 0) > 0 && (
          <div className="flex items-baseline gap-1.5">
            <dt className="m-0 w-24 shrink-0 text-muted-foreground">{t('pluginsPage.team.pipelines')}</dt>
            <dd className="m-0 flex min-w-0 flex-1 flex-wrap items-baseline gap-1 text-[11px] text-muted-foreground">
              {team.pipelines!.map((pipeline, index) => (
                <Chip key={`${pipeline.name}-${index}`} icon={<Workflow className="size-3" aria-hidden />} off>{pipeline.name}</Chip>
              ))}
            </dd>
          </div>
        )}
        <div className="flex items-baseline gap-1.5">
          <dt className="m-0 w-24 shrink-0 text-muted-foreground">{t('pluginsPage.team.startsWith')}</dt>
          <dd className="m-0 min-w-0 flex-1 text-muted-foreground/70">{t('pluginsPage.team.startsWithValue')}</dd>
        </div>
      </dl>
      {team.warnings.map((warning) => (
        <p key={warning} className="m-0 rounded bg-amber-500/10 px-2 py-1.5 text-[12px] text-amber-900 dark:text-amber-200">{warning}</p>
      ))}
    </section>
  );
}

const TASK_ROLES = ['code', 'review', 'merge', 'research', 'doc', 'chore'] as const;

/** "Coder" for `code`; a role this app does not know is shown as written. */
export function roleLabel(role: string): string {
  return (TASK_ROLES as readonly string[]).includes(role) ? t(`pluginsPage.team.role.${role as (typeof TASK_ROLES)[number]}`) : role;
}

/** One chip per name, then "+N more" for what the preview did not name; a count alone from an older daemon. */
function Chips({ icon, names, count, countKey, off }: {
  icon: React.ReactNode;
  names: string[] | undefined;
  count: number;
  countKey: 'pluginsPage.team.skills' | 'pluginsPage.team.mcpServers' | 'pluginsPage.team.routines';
  off?: boolean;
}): React.ReactElement | null {
  if (count <= 0) return null;
  if (!names?.length) return <Chip icon={icon} off={off}>{t(countKey, { count })}</Chip>;
  const rest = count - names.length;
  return (
    <>
      {names.map((name, index) => <Chip key={`${name}-${index}`} icon={icon} off={off}>{name}</Chip>)}
      {rest > 0 && <span className="inline-flex items-center px-1 py-0.5">{t('pluginsPage.team.more', { count: rest })}</span>}
    </>
  );
}

function Chip({ icon, off, children }: { icon: React.ReactNode; off?: boolean; children: React.ReactNode }): React.ReactElement {
  return (
    <span className="inline-flex items-center gap-1 rounded bg-background/60 px-1.5 py-0.5">
      {icon}
      {children}
      {off && (
        <span className="ml-0.5 rounded bg-muted px-1 text-[10px] font-medium uppercase tracking-wide">{t('pluginsPage.team.off')}</span>
      )}
    </span>
  );
}
