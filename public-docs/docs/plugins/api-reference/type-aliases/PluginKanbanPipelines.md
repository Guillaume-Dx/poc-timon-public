
<!-- Generated file. Do not edit by hand. Run npm run gen:sdk. -->

# Type Alias: PluginKanbanPipelines

> **PluginKanbanPipelines** = `object`

## Methods

### create()

> **create**(`input`): `Promise`\<[`PluginKanbanPipeline`](PluginKanbanPipeline.md)\>

#### Parameters

##### input

[`PluginKanbanPipelineInput`](PluginKanbanPipelineInput.md)

#### Returns

`Promise`\<[`PluginKanbanPipeline`](PluginKanbanPipeline.md)\>

***

### delete()

> **delete**(`id`): `Promise`\<`boolean`\>

#### Parameters

##### id

`string`

#### Returns

`Promise`\<`boolean`\>

***

### duplicate()

> **duplicate**(`id`, `input?`): `Promise`\<[`PluginKanbanPipeline`](PluginKanbanPipeline.md)\>

#### Parameters

##### id

`string`

##### input?

###### id?

`string`

###### name?

`string`

#### Returns

`Promise`\<[`PluginKanbanPipeline`](PluginKanbanPipeline.md)\>

***

### get()

> **get**(`id`): `Promise`\<[`PluginKanbanPipeline`](PluginKanbanPipeline.md) \| `undefined`\>

#### Parameters

##### id

`string`

#### Returns

`Promise`\<[`PluginKanbanPipeline`](PluginKanbanPipeline.md) \| `undefined`\>

***

### list()

> **list**(): `Promise`\<[`PluginKanbanPipeline`](PluginKanbanPipeline.md)[]\>

#### Returns

`Promise`\<[`PluginKanbanPipeline`](PluginKanbanPipeline.md)[]\>

***

### registerProof()

> **registerProof**(`proof`): () => `void`

#### Parameters

##### proof

[`PluginProofDefinition`](PluginProofDefinition.md)

#### Returns

() => `void`

***

### registerStepKind()

> **registerStepKind**(`kind`): () => `void`

#### Parameters

##### kind

[`PluginStepKindDefinition`](PluginStepKindDefinition.md)

#### Returns

() => `void`

***

### update()

> **update**(`id`, `patch`): `Promise`\<[`PluginKanbanPipeline`](PluginKanbanPipeline.md)\>

#### Parameters

##### id

`string`

##### patch

[`PluginKanbanPipelinePatch`](PluginKanbanPipelinePatch.md)

#### Returns

`Promise`\<[`PluginKanbanPipeline`](PluginKanbanPipeline.md)\>
