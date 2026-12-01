
<!-- Generated file. Do not edit by hand. Run npm run gen:sdk. -->

# Type Alias: PluginStepKindDefinition

> **PluginStepKindDefinition** = `object`

## Properties

### configFields?

> `optional` **configFields?**: `Record`\<`string`, [`PluginStepField`](PluginStepField.md)\>

***

### description?

> `optional` **description?**: `string`

***

### id

> **id**: `string`

***

### label

> **label**: `string`

***

### outputFields?

> `optional` **outputFields?**: `Record`\<`string`, [`PluginStepField`](PluginStepField.md)\>

***

### proofs?

> `optional` **proofs?**: `object`[]

#### field

> **field**: `string`

#### id

> **id**: `string`

***

### scope

> **scope**: `"job"`

***

### timeoutMs?

> `optional` **timeoutMs?**: `number`

***

### writesRemote?

> `optional` **writesRemote?**: `boolean`

## Methods

### run()

> **run**(`ctx`, `job`): [`PluginStepResult`](PluginStepResult.md) \| `Promise`\<[`PluginStepResult`](PluginStepResult.md)\>

#### Parameters

##### ctx

[`PluginStepRunContext`](PluginStepRunContext.md)

##### job

[`PluginStepJob`](PluginStepJob.md)

#### Returns

[`PluginStepResult`](PluginStepResult.md) \| `Promise`\<[`PluginStepResult`](PluginStepResult.md)\>
