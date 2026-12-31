import type { EngineOption, InstanceArgs } from "@arriero/core";
import {
  Button,
  Group,
  NumberInput,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
} from "@mantine/core";

import { TouchSelect } from "./TouchCombobox";
import type { InstanceFormController } from "./use-instance-form";

function OptionField({
  option,
  value,
  change,
}: {
  option: EngineOption;
  value: InstanceArgs[string] | undefined;
  change: (value: InstanceArgs[string] | undefined) => void;
}) {
  const effective = value === undefined ? option.default : value;
  const label = option.label + " (" + option.key + ")";
  const text = typeof effective === "string" ? effective : "";
  switch (option.type) {
    case "flag":
      return (
        <Switch
          label={label}
          checked={effective === true}
          onChange={(event) => change(event.currentTarget.checked)}
        />
      );
    case "integer":
      return (
        <NumberInput
          label={label}
          min={option.min ?? Number.MIN_SAFE_INTEGER}
          max={option.max ?? Number.MAX_SAFE_INTEGER}
          allowDecimal={false}
          value={typeof effective === "number" ? effective : ""}
          onChange={(n) => change(n === "" ? null : Number(n))}
        />
      );
    case "select":
      return (
        <TouchSelect
          label={label}
          data={option.values}
          clearable
          value={text || null}
          onChange={change}
        />
      );
    case "text":
      return (
        <TextInput
          label={label}
          value={text}
          onChange={(event) => change(event.currentTarget.value || null)}
        />
      );
  }
}

export function InstanceFormDefinitionSection({
  fm,
}: {
  fm: InstanceFormController;
}) {
  const { draft, definition, definitions, update, option, error, loading } =
    fm.engineForm;
  const extra = Object.entries(draft.args).filter(
    ([key]) => !definition?.options.some((o) => o.key === key),
  );
  return (
    <Stack gap="sm">
      <TouchSelect
        label="Engine definition"
        required
        searchable
        loading={loading}
        description="Add JSON definitions to config/engines and reload the configuration."
        data={definitions.map((d) => ({ value: d.id, label: d.name }))}
        value={draft.id}
        onChange={(id) => {
          const next = definitions.find((d) => d.id === id);
          if (next && next.id !== draft.id) fm.selectDefinition(next);
        }}
      />
      {error && (
        <Text size="xs" c="red">
          {error.message}
        </Text>
      )}
      {!definition && !loading && (
        <Text c="red">Missing definition {draft.id}</Text>
      )}
      {definition && definition.model.source !== "none" && (
        <TextInput
          required
          label={
            definition.model.source === "config-file"
              ? "Configuration file"
              : "Model"
          }
          value={draft.model}
          onChange={(event) => update({ model: event.currentTarget.value })}
        />
      )}
      {definition?.inputs?.map((input) => (
        <Textarea
          autosize
          key={input.role}
          required={input.required}
          label={input.label}
          description="One file or directory per line, relative to the working directory or absolute."
          value={draft.assets[input.role] ?? ""}
          onChange={(event) =>
            update({
              assets: {
                ...draft.assets,
                [input.role]: event.currentTarget.value,
              },
            })
          }
        />
      ))}
      <TextInput
        label="Served model ID"
        description="Optional model ID for proxied requests when the target has no model override."
        value={draft.servedModelName}
        onChange={(event) =>
          update({ servedModelName: event.currentTarget.value })
        }
      />
      {definition?.options.map((opt) => (
        <Group key={opt.key} align="flex-end" gap="xs" wrap="nowrap">
          <div style={{ flex: 1 }}>
            <OptionField
              option={opt}
              value={draft.args[opt.key]}
              change={(value) => option(opt.key, value)}
            />
          </div>
          {draft.args[opt.key] !== undefined && (
            <Button
              size="xs"
              variant="subtle"
              onClick={() => option(opt.key, undefined)}
            >
              Reset
            </Button>
          )}
        </Group>
      ))}
      {extra.map(([key, value]) => (
        <Group key={key} gap="xs">
          <Text size="sm">
            {key} {JSON.stringify(value)}
          </Text>
          <Button
            variant="subtle"
            size="xs"
            onClick={() => option(key, undefined)}
          >
            Remove
          </Button>
        </Group>
      ))}
      <Textarea
        label="Extra arguments"
        description="JSON array of literal tokens after the launch prefix and before the managed model and flags."
        placeholder='["serve", "--verbose"]'
        value={draft.tokens}
        onChange={(event) => update({ tokens: event.currentTarget.value })}
        autosize
        minRows={2}
      />
    </Stack>
  );
}
