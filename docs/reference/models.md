---
title: Models
description: client.models — the model catalog, single-model reads and published input schemas.
---

```ts
client.models.list(): Promise<ModelRecord[]>
client.models.retrieve(model: string): Promise<ModelRecord>
client.models.paramsSchema(model: string): Promise<unknown | null>
```

## `list()`

Reads the **whole catalog**, across all pages, from `GET /v1/models`. Every call reads the
network; the result also refreshes the cache `paramsSchema` uses. The returned array is a copy.

## `retrieve(model)`

Reads one model by name (`GET /v1/models/{model}`). Names are org-qualified, like
`org/model:fp8`. Raises `NotFoundError` for an unknown name.

## `paramsSchema(model)`

The model's published input schema, or `null` when none is published. Served from the catalog
cache, which is re-read when it is more than five minutes old. Matches `model` against a
record's `id` or its `vorq.family`. `submit` and `batches.submit` call it for
[local validation](./submit.md#local-validation).

## `ModelRecord`

An OpenAI-shaped model object plus a `vorq` block:

| Member | Type | Meaning |
| --- | --- | --- |
| `id` | `string` | The model name you pass to `submit`. |
| `object` | `string` | `"model"`. |
| `owned_by` | `string` | |
| `vorq.model_id` | `string \| number` | The on-chain integer id. `asks` and `jobs` filter by it: `Number(model.vorq.model_id)`. |
| `vorq.enabled` | `boolean` | |
| `vorq.family` | `string` | |
| `vorq.params_schema` | `unknown` | The published input schema (JSON Schema subset). |
| `vorq.context_length` | `number \| null` | The context window in tokens; `null` where the catalog states none. |
| `vorq.max_output_tokens` | `number \| null` | The most tokens one answer may carry; `null` where the catalog states none. |
| `vorq.input_modalities` | `string[] \| null` | The input types the model takes (`"text"`, `"image"`, …); `null` where the catalog states none. |
| `vorq.supported_parameters` | `string[] \| null` | The request parameters the model honours (`"tools"`, …); `null` where the catalog states none. |

Fields not named in the type are still present on the value.
