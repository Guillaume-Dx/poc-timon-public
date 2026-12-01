'use client';

/**
 * What the detail sheet of a team pack adds: where the pack is installed
 * (the agent import's `packs`), a way to install it in another project (the
 * agent import's assistant, opened by event), the removal of an installation,
 * and the agents of its document.
 *
 * Removing an installation keeps its agents unless the person ticks the box:
 * the agents have memories and conversations of their own by then.
 */
import { useState } from 'react';
import Link from 'next/link';
import { Folder, Plus, Workflow } from 'lucide-react';
import { toast } from 'sonner';
import { TeamAvatars } from '@/components/team-avatars';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { t } from '@/lib/i18n';
import { formatDate } from '@/lib/intl';
import {
  openTeamAssistant, refreshPackInstallations, removePackInstallation, usePackInstallations,
  type PackInstallation, type TeamAgent,
} from '@/lib/team-packs';

const SECTION_TITLE = 'm-0 text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground';

/** An entry from an older agent import has no pipeline list; anything malformed shows none. */
function pipelinesOf(installation: PackInstallation): Array<{ id: string; name: string }> {
  return Array.isArray(installation.pipelines)
    ? installation.pipelines.filter((p) => typeof p?.id === 'string' && typeof p.name === 'string')
    : [];
}

export function PluginTeamInstallations({ pluginId, label, canInstall }: {
  pluginId: string;
  label: string;
  /** The pack is active: the agent import can read its document. */
  canInstall: boolean;
}): React.ReactElement {
  const all = usePackInstallations();
  const installations = (all ?? []).filter((i) => i.id === pluginId);
  const [removing, setRemoving] = useState<PackInstallation | null>(null);

  return (
    <section className="space-y-2" data-testid="team-installations">
      <div className="flex items-center justify-between gap-2">
        <h3 className={SECTION_TITLE}>{t('pluginsPage.team.installations', { count: installations.length })}</h3>
        {canInstall && (
          <Button variant="outline" size="sm" className="h-7 gap-1.5 text-[12px]" onClick={() => openTeamAssistant(pluginId, label, installations.length > 0 ? 'new' : undefined)}>
            <Plus aria-hidden />
            {t(installations.length > 0 ? 'pluginsPage.team.installAnother' : 'pluginsPage.team.installFirst')}
          </Button>
        )}
      </div>
      {all !== null && installations.length === 0 && (
        <p className="m-0 text-[12px] text-muted-foreground">{t('pluginsPage.team.notSetUp')}</p>
      )}
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {installations.map((installation) => (
          <li key={installation.installation} className="flex items-center gap-3 rounded-md bg-muted/40 px-3 py-2">
            <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="m-0 truncate text-[13px]">{installation.project}</p>
              <p className="m-0 truncate text-[11px] text-muted-foreground">
                {t('pluginsPage.team.installationLine', {
                  count: installation.agents.length,
                  date: formatDate(installation.installedAt, { month: 'short', day: 'numeric' }),
                })}
              </p>
              {pipelinesOf(installation).length > 0 && (
                <p className="m-0 mt-1 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                  {pipelinesOf(installation).map((pipeline) => (
                    <Link
                      key={pipeline.id}
                      href={`/pipelines?pipeline=${encodeURIComponent(pipeline.id)}`}
                      className="inline-flex max-w-full items-center gap-1 rounded bg-background/60 px-1.5 py-0.5 hover:bg-muted"
                    >
                      <Workflow className="size-3 shrink-0" aria-hidden />
                      <span className="truncate">{pipeline.name}</span>
                    </Link>
                  ))}
                </p>
              )}
            </div>
            <Link
              href={`/agents?project=${encodeURIComponent(installation.project)}`}
              className="rounded px-2 py-1 text-[12px] font-medium hover:bg-muted"
            >
              {t('pluginsPage.team.show')}
            </Link>
            <button
              type="button"
              onClick={() => setRemoving(installation)}
              className="rounded px-2 py-1 text-[12px] font-medium text-destructive hover:bg-destructive/10"
            >
              {t('pluginsPage.team.remove')}
            </button>
          </li>
        ))}
      </ul>
      <RemoveInstallationDialog label={label} installation={removing} onClose={() => setRemoving(null)} />
    </section>
  );
}

function RemoveInstallationDialog({ label, installation, onClose }: {
  label: string;
  installation: PackInstallation | null;
  onClose: () => void;
}): React.ReactElement {
  // Unticked every time the dialog opens: trashing agents is never the default.
  const [removeAgents, setRemoveAgents] = useState(false);
  const [busy, setBusy] = useState(false);
  const names = installation?.agents.map((a) => a.name) ?? [];
  const pipelines = installation ? pipelinesOf(installation).map((p) => p.name) : [];
  const project = installation?.project ?? '';

  const confirm = async (): Promise<void> => {
    if (!installation) return;
    const target = installation;
    const withAgents = removeAgents && names.length > 0;
    setBusy(true);
    try {
      const result = await removePackInstallation(target.id, target.installation, withAgents);
      toast.success(t('pluginsPage.team.removed', { name: label, project: target.project }));
      if (result.failed.length > 0) {
        toast.error(t('pluginsPage.team.trashFailed', { count: result.failed.length, names: result.failed.join(', ') }));
      }
      refreshPackInstallations();
      onClose();
    } catch (err) {
      toast.error(t('pluginsPage.team.removeFailed', { reason: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={installation !== null}
      onOpenChange={(open) => {
        if (busy) return;
        if (!open) { setRemoveAgents(false); onClose(); }
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader className="text-left">
          <DialogTitle>{t('pluginsPage.team.removeTitle', { name: label, project })}</DialogTitle>
          <DialogDescription>{t('pluginsPage.team.removeBody')}</DialogDescription>
        </DialogHeader>
        {names.length > 0 && (
          <label className="flex cursor-pointer items-start gap-3 rounded-md bg-muted/40 px-3 py-2.5">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-destructive"
              checked={removeAgents}
              disabled={busy}
              onChange={(e) => setRemoveAgents(e.target.checked)}
            />
            <span className="min-w-0">
              <span className="block text-[13px] font-medium">{t('pluginsPage.team.removeAgents', { count: names.length })}</span>
              <span className="block text-[11px] text-muted-foreground">{t('pluginsPage.team.removeAgentsHint', { names: names.join(', ') })}</span>
              {pipelines.length > 0 && (
                <span className="mt-1 block text-[11px] text-muted-foreground">
                  {t('pluginsPage.team.removePipelinesHint', { names: pipelines.join(', ') })}
                </span>
              )}
            </span>
          </label>
        )}
        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" disabled={busy} onClick={() => { setRemoveAgents(false); onClose(); }}>
            {t('pluginsPage.install.cancel')}
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => { void confirm().then(() => setRemoveAgents(false)); }}>
            {t('pluginsPage.team.removeConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The agents of the pack's document, each with the role its author suggests. */
export function PluginTeamMembers({ agents }: { agents: readonly TeamAgent[] }): React.ReactElement | null {
  if (agents.length === 0) return null;
  return (
    <section className="space-y-2">
      <h3 className={SECTION_TITLE}>{t('pluginsPage.team.members')}</h3>
      <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
        {agents.map((agent, index) => (
          <li key={`${agent.displayName}-${index}`} className="flex items-center gap-2 rounded-md bg-muted/40 py-1 pl-1.5 pr-2.5 text-[12px]">
            <TeamAvatars names={[agent.displayName]} size="sm" />
            <span className="font-medium">{agent.displayName}</span>
            {agent.role && <span className="text-[11px] text-muted-foreground">{agent.role}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
