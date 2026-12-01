
<!-- Generated file. Do not edit by hand. Run npm run gen:sdk. -->

# Type Alias: PluginAutomationEventMap

> **PluginAutomationEventMap** = `{ [K in Exclude<PluginAutomationEventKind, PluginLegacyPipelineEventKind>]: PluginAutomationEvent extends infer E ? E extends { kind: infer Kd } ? K extends Kd ? E : never : never : never }` & `object`

## Type Declaration

### pipeline\_created

> **pipeline\_created**: [`PluginPipelineEvent`](PluginPipelineEvent.md)

### pipeline\_deleted

> **pipeline\_deleted**: [`PluginPipelineEvent`](PluginPipelineEvent.md)

### pipeline\_run\_started

> **pipeline\_run\_started**: [`PluginPipelineRunStartedEvent`](PluginPipelineRunStartedEvent.md)

### pipeline\_updated

> **pipeline\_updated**: [`PluginPipelineEvent`](PluginPipelineEvent.md)
