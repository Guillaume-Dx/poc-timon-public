
<!-- Generated file. Do not edit by hand. Run npm run gen:sdk. -->

# Type Alias: PluginPipelineStepDefinition

> **PluginPipelineStepDefinition** = `object`

## Properties

### config?

> `optional` **config?**: `Record`\<`string`, [`PluginPipelineConfigValue`](PluginPipelineConfigValue.md)\>

***

### createdBy?

> `optional` **createdBy?**: `"daemon"` \| `"pilot"`

***

### id

> **id**: `string`

***

### instructions?

> `optional` **instructions?**: `string`

***

### kind

> **kind**: `"code"` \| `"review"` \| `"merge"` \| `"doc"` \| `"open_pr"` \| `"wait_checks"` \| `"wait_remote_review"` \| `"wait_remote_merge"` \| `` `${string}:${string}` ``

***

### maxIterations?

> `optional` **maxIterations?**: `number`

***

### on?

> `optional` **on?**: `object`

#### fail?

> `optional` **fail?**: `string`

#### pass?

> `optional` **pass?**: `string`

#### timeout?

> `optional` **timeout?**: `string`

***

### onFail?

> `optional` **onFail?**: `"ask"` \| `"repair"`

***

### output?

> `optional` **output?**: `Record`\<`string`, [`PluginPipelineOutputField`](PluginPipelineOutputField.md)\>

***

### proof?

> `optional` **proof?**: [`PluginPipelineProof`](PluginPipelineProof.md)[]

***

### role?

> `optional` **role?**: `string`

***

### scope?

> `optional` **scope?**: `"part"` \| `"job"`

***

### terminal?

> `optional` **terminal?**: `boolean`
