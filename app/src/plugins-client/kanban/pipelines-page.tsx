'use client';

import type { ReactElement } from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { t } from '@/lib/i18n';
import { PipelineEditorHost } from './pipeline-editor-host';

/** `/kanban/pipelines`: how a job goes through the Kanban, pipeline by pipeline. */
export function KanbanPipelinesPage(): ReactElement {
  return (
    <div className="relative z-[1] flex h-full min-h-0 flex-col px-3 pb-4 pt-3 sm:px-6">
      <header className="flex flex-wrap items-center gap-3 pb-3">
        <Link
          href="/kanban"
          aria-label={t('kanbanPipelines.backToKanban')}
          className="grid size-8 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden />
        </Link>
        <h1 className="m-0 text-[22px] font-semibold -tracking-[0.01em]">{t('kanbanPipelines.title')}</h1>
        <span className="text-[13px] text-muted-foreground">{t('kanbanPipelines.subtitle')}</span>
      </header>
      <PipelineEditorHost />
    </div>
  );
}
