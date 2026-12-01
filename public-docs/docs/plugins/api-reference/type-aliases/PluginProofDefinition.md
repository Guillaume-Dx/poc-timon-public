
<!-- Generated file. Do not edit by hand. Run npm run gen:sdk. -->

# Type Alias: PluginProofDefinition

> **PluginProofDefinition** = `object`

## Properties

### description?

> `optional` **description?**: `string`

***

### fieldType

> **fieldType**: [`PluginPipelineFieldType`](PluginPipelineFieldType.md)

***

### id

> **id**: `string`

***

### label

> **label**: `string`

***

### settingsFields?

> `optional` **settingsFields?**: `Record`\<`string`, [`PluginStepField`](PluginStepField.md)\>

***

### timeoutMs?

> `optional` **timeoutMs?**: `number`

## Methods

### check()

> **check**(`value`, `settings`): `boolean` \| `Promise`\<`boolean`\>

#### Parameters

##### value

`unknown`

##### settings

`Record`\<`string`, [`PluginPipelineConfigValue`](PluginPipelineConfigValue.md)\>

#### Returns

`boolean` \| `Promise`\<`boolean`\>
